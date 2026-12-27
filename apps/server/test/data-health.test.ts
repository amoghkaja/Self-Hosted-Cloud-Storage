import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type HealthStatus, MiB, type Volume } from '@familycloud/shared/all';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { alerts, auditLog, blobs, nodes } from '../src/db/schema';
import { hashBlob, moveLanded } from '../src/jobs/maintenance';
import { verifyFile, verifyFiles } from '../src/jobs/verify';
import { checkHealth, diskProblem } from '../src/lib/health';
import { VOLUME_MARKER } from '../src/storage/volume-manager';
import {
  addMember,
  bytes,
  type Client,
  createTestEnv,
  setupAdmin,
  type TestEnv,
  uploadFile,
} from './helpers';

const DAY = 24 * 3600_000;
const FAST = { bytesPerSecond: 1e12 };
/** Permissions don't stop root, so a file can't be made unreadable for it that way. */
const asRoot = process.getuid?.() === 0;

let env: TestEnv;
let admin: Client;
let member: Client;
let root: string;
let disk: Volume;

beforeAll(async () => {
  env = await createTestEnv();
  const a = await setupAdmin(env);
  admin = a.client;
  root = a.me.rootNodeId;
  member = (await addMember(env, admin, 'kid@example.com')).client;
  disk = (await admin.get('/admin/overview')).body.volumes[0];
});
afterAll(async () => {
  await env.close();
});
// Every test starts with no files, and nothing to report.
beforeEach(async () => {
  await env.ctx.db.delete(nodes).where(eq(nodes.type, 'file'));
  await env.ctx.db.delete(blobs);
  await env.ctx.db.delete(alerts);
  await env.ctx.settings.setRaw('fileCheck', null);
  env.jobs.sent.length = 0;
});

let n = 0;
async function put(data = bytes(4_000, ++n + 900), name = `file-${++n}.bin`) {
  const up = await uploadFile(admin, root, name, data);
  const id = up.final!.body.node.id as string;
  const [node] = await env.ctx.db.select().from(nodes).where(eq(nodes.id, id));
  await hashBlob(env.ctx, node!.blobId!);
  return {
    id,
    name,
    data,
    blob: node!.blobId!,
    file: env.ctx.volumes.blobPath(disk.path, node!.blobId!),
  };
}
const rowOf = async (blob: string) =>
  (await env.ctx.db.select().from(blobs).where(eq(blobs.id, blob)))[0]!;
const health = async (): Promise<HealthStatus> => (await admin.get('/admin/health')).body;
const flip = async (file: string) => {
  const data = await readFile(file);
  data[1234]! ^= 1;
  await writeFile(file, data);
};
/** The whole of the nightly run. */
const night = async (opts = {}) => {
  const done = await verifyFiles(env.ctx, { ...FAST, ...opts });
  await checkHealth(env.ctx);
  return done;
};
async function whileUnplugged(run: () => Promise<unknown>) {
  const marker = path.join(disk.path, VOLUME_MARKER);
  await rename(disk.path, `${disk.path}.away`);
  await mkdir(disk.path); // the empty folder it was mounted on
  env.ctx.volumes.invalidate();
  try {
    await run();
  } finally {
    await rm(disk.path, { recursive: true });
    await rename(`${disk.path}.away`, disk.path);
    env.ctx.volumes.invalidate();
    expect(await readFile(marker, 'utf8')).toContain(disk.id);
  }
}

describe('the nightly file check', () => {
  it('finds nothing wrong with good files, and leaves them alone for a month', async () => {
    const a = await put();
    const b = await put();
    expect(await night()).toEqual({ checked: 2, damaged: 0 });
    expect(await rowOf(a.blob)).toMatchObject({ damage: null, verifiedAt: expect.any(Date) });
    expect(await night()).toEqual({ checked: 0, damaged: 0 });
    await env.ctx.db
      .update(blobs)
      .set({ verifiedAt: new Date(Date.now() - 31 * DAY) })
      .where(eq(blobs.id, b.blob));
    expect(await night()).toEqual({ checked: 1, damaged: 0 });
    const h = await health();
    expect(h.alerts).toEqual([]);
    expect(h.files).toMatchObject({ total: 2, unchecked: 0, damaged: [] });
    expect(h.files.lastRunAt).not.toBeNull();
  });

  it('finds one changed byte, and changes nothing itself', async () => {
    const f = await put();
    await put();
    await flip(f.file);
    const before = await readFile(f.file);
    expect(await night()).toEqual({ checked: 2, damaged: 1 });
    expect(await rowOf(f.blob)).toMatchObject({ damage: 'changed', volumeId: disk.id });
    expect((await readFile(f.file)).equals(before)).toBe(true);
    const h = await health();
    expect(h.alerts).toEqual([{ kind: 'file-damaged', count: 1, latestAt: expect.any(String) }]);
    expect(h.files.damaged).toEqual([
      {
        blobId: f.blob,
        name: f.name,
        owner: expect.any(String),
        problem: 'changed',
        place: path.relative(env.ctx.config.volumesRoot, f.file),
        checkedAt: expect.any(String),
      },
    ]);
    // Still there for its owner: most of a damaged photo is better than none of it.
    expect((await admin.get(`/nodes/${f.id}/content`)).status).toBe(200);
    const log = await env.ctx.db.select().from(auditLog).where(eq(auditLog.action, 'file.damaged'));
    expect(log.filter((l) => l.targetId === f.id)).toHaveLength(1);
    await night();
    const again = await env.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'file.damaged'), eq(auditLog.targetId, f.id)));
    expect(again).toHaveLength(1);
  });

  it('reads damaged files again each night, and takes it back when they are right again', async () => {
    const f = await put();
    await flip(f.file);
    await night();
    expect((await health()).alerts).toHaveLength(1);
    await writeFile(f.file, f.data); // a good copy from the backup
    expect(await night()).toEqual({ checked: 1, damaged: 0 });
    expect(await rowOf(f.blob)).toMatchObject({ damage: null });
    expect(await health()).toMatchObject({ alerts: [], files: { damaged: [] } });
  });

  it('finds a missing file', async () => {
    const f = await put();
    await put();
    await rm(f.file);
    await night();
    expect(await rowOf(f.blob)).toMatchObject({ damage: 'missing' });
  });

  it.skipIf(asRoot)('finds a file the disk cannot read, when it can read others', async () => {
    const f = await put();
    await put();
    await chmod(f.file, 0);
    await night();
    expect(await rowOf(f.blob)).toMatchObject({ damage: 'unreadable' });
    expect((await health()).disks[0]!.problem).toBeNull();
    await chmod(f.file, 0o600);
  });

  it.skipIf(asRoot)('blames the disk, not its files, when nothing on it can be read', async () => {
    const files = [await put(), await put(), await put(), await put()];
    for (const f of files) await chmod(f.file, 0);
    expect(await night()).toEqual({ checked: 0, damaged: 0 });
    for (const f of files) expect(await rowOf(f.blob)).toMatchObject({ damage: null });
    const h = await health();
    expect(h.alerts.map((a) => a.kind)).toEqual(['disk-unreadable']);
    expect(h.disks[0]!.problem).toBe('unreadable');
    for (const f of files) await chmod(f.file, 0o600);
    expect(await night()).toEqual({ checked: 4, damaged: 0 });
    expect((await health()).alerts).toEqual([]);
  });

  it.skipIf(asRoot)('blames a disk that fails part way, when only big files are left', async () => {
    // Read just before it failed: the server can still read these, from its memory.
    await put();
    await put();
    const big = [];
    for (let i = 0; i < 11; i++) big.push(await put());
    await env.ctx.db.update(blobs).set({ createdAt: new Date(Date.now() - 7 * DAY) });
    for (const f of big) {
      await env.ctx.db
        .update(blobs)
        .set({ size: 200 * MiB })
        .where(eq(blobs.id, f.blob));
      await chmod(f.file, 0);
    }
    expect(await night()).toEqual({ checked: 2, damaged: 0 });
    for (const f of big) expect(await rowOf(f.blob)).toMatchObject({ damage: null });
    expect((await health()).alerts.map((a) => a.kind)).toEqual(['disk-unreadable']);
  });

  it.skipIf(asRoot).each([
    [3, 2],
    [4, 2],
    [9, 8],
  ])('on a disk with %i files, finds the %i it cannot read', async (total, bad) => {
    const files = [];
    for (let i = 0; i < total; i++) files.push(await put());
    for (const f of files.slice(0, bad)) await chmod(f.file, 0);
    expect(await night()).toEqual({ checked: total, damaged: bad });
    const h = await health();
    expect(h.files.damaged.map((d) => d.problem)).toEqual(Array(bad).fill('unreadable'));
    expect(h.disks[0]!.problem).toBeNull();
  });

  it('says nothing about files on an unplugged disk, and checks them when it is back', async () => {
    const f = await put();
    await put();
    await whileUnplugged(async () => {
      expect(await verifyFiles(env.ctx, FAST)).toEqual({ checked: 0, damaged: 0 });
      expect(await rowOf(f.blob)).toMatchObject({ damage: null, verifiedAt: null });
    });
    expect(await night()).toEqual({ checked: 2, damaged: 0 });
  });

  it('says nothing about a file deleted while it was being read', async () => {
    const f = await put();
    const vm = env.ctx.volumes;
    const spy = vi.spyOn(vm, 'pathOf').mockImplementationOnce(async () => {
      await env.ctx.db.delete(nodes).where(eq(nodes.id, f.id));
      await env.ctx.db.delete(blobs).where(eq(blobs.id, f.blob));
      await rm(f.file);
      return disk.path;
    });
    expect(await night()).toEqual({ checked: 0, damaged: 0 });
    spy.mockRestore();
    expect((await health()).alerts).toEqual([]);
  });

  it('follows a file that moved to another disk meanwhile', async () => {
    const dir = path.join(env.ctx.config.volumesRoot, 'second');
    await mkdir(dir, { recursive: true });
    const second = (await admin.post('/admin/volumes', { name: 'second', path: dir })).body;
    await admin.patch(`/admin/volumes/${second.id}`, { status: 'readonly' });
    const f = await put();
    const vm = env.ctx.volumes;
    const there = vm.blobPath(dir, f.blob);
    const spy = vi.spyOn(vm, 'pathOf').mockImplementationOnce(async () => {
      await mkdir(path.dirname(there), { recursive: true });
      await rename(f.file, there);
      await env.ctx.db.update(blobs).set({ volumeId: second.id }).where(eq(blobs.id, f.blob));
      return disk.path;
    });
    expect(await night()).toEqual({ checked: 1, damaged: 0 });
    spy.mockRestore();
    expect(await rowOf(f.blob)).toMatchObject({ damage: null, volumeId: second.id });

    // Misread at its old place, just before the row pointed at the good copy on the other disk.
    await env.ctx.db
      .update(blobs)
      .set({ volumeId: disk.id, verifiedAt: null })
      .where(eq(blobs.id, f.blob));
    await writeFile(f.file, bytes(4_000, 3));
    const misread = vi.spyOn(vm, 'pathOf').mockImplementationOnce(async () => {
      await env.ctx.db.update(blobs).set({ volumeId: second.id }).where(eq(blobs.id, f.blob));
      return disk.path;
    });
    expect(await night()).toEqual({ checked: 1, damaged: 0 });
    misread.mockRestore();
    expect(await rowOf(f.blob)).toMatchObject({ damage: null, volumeId: second.id });
    await rm(f.file);

    // The same after the database was restored from before the move.
    await env.ctx.db
      .update(blobs)
      .set({ volumeId: disk.id, verifiedAt: null })
      .where(eq(blobs.id, f.blob));
    expect(await night()).toEqual({ checked: 1, damaged: 0 });
    expect(await rowOf(f.blob)).toMatchObject({ damage: null, volumeId: second.id });
  });

  it('stops when the night is over, and goes on from there the next night', async () => {
    const files = [];
    for (let i = 0; i < 6; i++) files.push(await put(bytes(40_000, 70 + i)));
    // About 100 ms for each file.
    const first = await verifyFiles(env.ctx, { forMs: 250, bytesPerSecond: 400_000 });
    expect(first.checked).toBeGreaterThan(0);
    expect(first.checked).toBeLessThan(6);
    const second = await verifyFiles(env.ctx, FAST);
    expect(first.checked + second.checked).toBe(6);
  });

  it('keeps to its speed', async () => {
    await put(bytes(300_000, 5));
    const started = Date.now();
    await verifyFiles(env.ctx, { bytesPerSecond: 1_000_000 });
    expect(Date.now() - started).toBeGreaterThan(200);
  });

  it('ends when a file keeps changing places, rather than going round in circles', async () => {
    const f = await put();
    const real = env.ctx.db.update.bind(env.ctx.db);
    const spy = vi.spyOn(env.ctx.db, 'update').mockImplementation(((table: typeof blobs) => {
      if (table !== blobs) return real(table);
      return { set: () => ({ where: () => ({ returning: async () => [] }) }) };
    }) as never);
    try {
      expect(await verifyFiles(env.ctx, { ...FAST, forMs: 60_000 })).toEqual({
        checked: 0,
        damaged: 0,
      });
    } finally {
      spy.mockRestore();
    }
    expect(await rowOf(f.blob)).toMatchObject({ verifiedAt: null });
  });
});

describe('a damaged file does not spread', () => {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const again = (data: Buffer, name: string) =>
    admin.post('/uploads/instant', { parentId: root, name, size: data.length, sha256: sha(data) });

  it('uploading the good copy stores it, instead of pointing at the damaged one', async () => {
    const f = await put();
    expect((await again(f.data, 'copy.bin')).body.node).not.toBeNull();
    await flip(f.file);
    await night();
    expect((await again(f.data, 'from my phone.bin')).body.node).toBeNull();
    // Sent in full, it is a good copy, and the one that is used from then on.
    const good = await put(f.data, 'from my phone.bin');
    const third = (await again(f.data, 'third.bin')).body.node;
    const [node] = await env.ctx.db.select().from(nodes).where(eq(nodes.id, third.id));
    expect(node!.blobId).toBe(good.blob);
  });

  it('is not reused either when it is found out just as the upload starts', async () => {
    const f = await put();
    const real = env.ctx.volumes.status.bind(env.ctx.volumes);
    // After the copies are listed, and before one is locked.
    const spy = vi.spyOn(env.ctx.volumes, 'status').mockImplementationOnce(async (...args) => {
      await env.ctx.db.update(blobs).set({ damage: 'changed' }).where(eq(blobs.id, f.blob));
      return real(...args);
    });
    expect((await again(f.data, 'copy.bin')).body.node).toBeNull();
    spy.mockRestore();
  });

  it('is not offered as one of two copies to clean up', async () => {
    const data = bytes(5_000, 31);
    const bad = await put(data, 'a.bin');
    await put(data, 'b.bin');
    expect((await admin.get('/cleanup')).body.duplicates).toHaveLength(1);
    await flip(bad.file);
    await night();
    expect((await admin.get('/cleanup')).body.duplicates).toHaveLength(0);
  });

  it('is noticed when it is moved between disks', async () => {
    const dir = path.join(env.ctx.config.volumesRoot, 'landing');
    await mkdir(dir, { recursive: true });
    const card = (await admin.post('/admin/volumes', { name: 'landing', path: dir })).body;
    await admin.patch(`/admin/volumes/${card.id}`, { landing: true });
    const f = await put();
    const file = env.ctx.volumes.blobPath(dir, f.blob);
    await flip(file);
    await moveLanded(env.ctx);
    expect(await rowOf(f.blob)).toMatchObject({ damage: 'changed', volumeId: card.id });
    await writeFile(file, f.data);
    await verifyFile(env.ctx, f.blob);
    expect(await rowOf(f.blob)).toMatchObject({ damage: null });
    await admin.patch(`/admin/volumes/${card.id}`, { landing: false, status: 'readonly' });
  });
});

it('a file cut short before its checksum was taken is damaged, until it is whole again', async () => {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const f = await put();
  const setSha = (sha256: string | null) =>
    env.ctx.db.update(blobs).set({ sha256 }).where(eq(blobs.id, f.blob));
  await setSha(null);
  await truncate(f.file, 1_000);
  await hashBlob(env.ctx, f.blob);
  expect(await rowOf(f.blob)).toMatchObject({ damage: 'changed', sha256: null });
  await verifyFile(env.ctx, f.blob);
  expect(await rowOf(f.blob)).toMatchObject({ damage: 'changed', verifiedAt: expect.any(Date) });
  await hashBlob(env.ctx, f.blob); // asked for again every hour
  await night();
  expect(await rowOf(f.blob)).toMatchObject({ damage: 'changed', sha256: null });
  // Not even the checksum of what is left makes it right.
  await setSha(sha(f.data.subarray(0, 1_000)));
  await night();
  expect(await rowOf(f.blob)).toMatchObject({ damage: 'changed' });

  await setSha(null);
  await writeFile(f.file, f.data); // a good copy from the backup
  await verifyFile(env.ctx, f.blob);
  await hashBlob(env.ctx, f.blob);
  expect(await rowOf(f.blob)).toMatchObject({ damage: null, sha256: sha(f.data) });
});

it('finds a file that went missing before its checksum was taken', async () => {
  const f = await put();
  const fine = await put();
  await env.ctx.db.update(blobs).set({ sha256: null });
  await rm(f.file);
  expect(await night()).toEqual({ checked: 2, damaged: 1 });
  expect(await rowOf(f.blob)).toMatchObject({ damage: 'missing' });
  expect(await rowOf(fine.blob)).toMatchObject({ damage: null });
  expect((await health()).alerts).toMatchObject([{ kind: 'file-damaged', count: 1 }]);
});

describe('alerts', () => {
  const open = () => env.ctx.db.select().from(alerts).where(isNull(alerts.resolvedAt));

  it('opens one per problem, closes it when solved, and can open again', async () => {
    const f = await put();
    await flip(f.file);
    await night();
    const [first] = await open();
    await checkHealth(env.ctx);
    await Promise.all([checkHealth(env.ctx), checkHealth(env.ctx)]);
    expect((await open()).map((a) => a.id)).toEqual([first!.id]);
    await writeFile(f.file, f.data);
    await night();
    expect(await open()).toEqual([]);
    await flip(f.file);
    await env.ctx.db.update(blobs).set({ verifiedAt: null });
    await night();
    const [second] = await open();
    expect(second!.id).not.toBe(first!.id);
  });

  it('is about files people have: not the trash, nor an older version', async () => {
    const f = await put();
    await flip(f.file);
    await night();
    expect(await open()).toHaveLength(1);
    await admin.del(`/nodes/${f.id}`);
    await checkHealth(env.ctx);
    expect(await open()).toEqual([]);

    const g = await put(bytes(3_000, 77), 'letter.txt');
    await flip(g.file);
    await night();
    expect(await open()).toHaveLength(1);
    // Its owner replaces it with the good one: the damaged bytes are now only the older version.
    await uploadFile(admin, root, 'letter.txt', g.data, { onConflict: 'replace' });
    await checkHealth(env.ctx);
    expect(await open()).toEqual([]);
    expect((await health()).files.damaged).toEqual([]);
  });

  it('tells of a virus until someone has dealt with it', async () => {
    const f = await put();
    await env.ctx.db.update(blobs).set({ scanStatus: 'infected' }).where(eq(blobs.id, f.blob));
    await checkHealth(env.ctx);
    expect((await health()).alerts).toMatchObject([{ kind: 'virus', count: 1 }]);
    await admin.post(`/admin/scanner/blobs/${f.blob}/allow`, {});
    await checkHealth(env.ctx);
    expect((await health()).alerts).toEqual([]);
  });

  it('tells of an offline disk only once it has been away for a while', async () => {
    await whileUnplugged(async () => {
      await checkHealth(env.ctx);
      expect((await health()).alerts).toEqual([]);
      expect((await health()).disks[0]!.problem).toBe('offline');
      await env.ctx.db.update(alerts).set({ openedAt: new Date(Date.now() - 10 * 60_000) });
      await checkHealth(env.ctx);
      expect((await health()).alerts).toMatchObject([{ kind: 'disk-offline', count: 1 }]);
    });
    await checkHealth(env.ctx);
    expect((await health()).alerts).toEqual([]);
  });

  it('calls a disk full under 10% free, and until there is over 12% again', () => {
    const at = (free: number, full: boolean) =>
      diskProblem(
        { status: 'active', online: true, disk: { totalBytes: 1000, freeBytes: free } },
        { full },
      );
    expect(at(100, false)).toBeNull();
    expect(at(99, false)).toBe('full');
    expect(at(119, true)).toBe('full');
    expect(at(120, true)).toBeNull();
    expect(at(119, false)).toBeNull();
    expect(diskProblem({ status: 'retired', online: false, disk: null })).toBeNull();
  });

  it('forgets solved problems after three months', async () => {
    const old = (days: number) => new Date(Date.now() - days * DAY);
    await env.ctx.db.insert(alerts).values([
      { kind: 'virus', subject: 'a', resolvedAt: old(100) },
      { kind: 'virus', subject: 'b', resolvedAt: old(80) },
    ]);
    await checkHealth(env.ctx);
    expect((await env.ctx.db.select().from(alerts)).map((a) => a.subject)).toEqual(['b']);
  });
});

describe('Admin → Overview → Health', () => {
  it('is for admins only', async () => {
    const f = await put();
    expect((await member.get('/admin/health')).status).toBe(403);
    expect((await member.post(`/admin/health/files/${f.blob}/check`, {})).status).toBe(403);
  });

  it('checks a damaged file again on request, and only a damaged one', async () => {
    const f = await put();
    expect((await admin.post(`/admin/health/files/${f.blob}/check`, {})).status).toBe(404);
    await flip(f.file);
    await night();
    env.jobs.sent.length = 0;
    expect((await admin.post(`/admin/health/files/${f.blob}/check`, {})).status).toBe(200);
    expect(env.jobs.take('verify-file')).toEqual([
      { name: 'verify-file', data: { blobId: f.blob } },
    ]);
    await stat(f.file);
  });

  it('counts a file with copies once, and lists each name of it once', async () => {
    const f = await put(undefined, 'a.bin');
    const folder = (await admin.post('/folders', { parentId: root, name: 'more' })).body.id;
    expect((await admin.post(`/nodes/${f.id}/copy`, { parentId: folder })).status).toBe(200);
    await flip(f.file);
    await night();
    const { files } = await health();
    expect(files.damagedCount).toBe(1);
    expect(files.damaged.map((d) => d.name)).toEqual(['a.bin']);
  });
});
