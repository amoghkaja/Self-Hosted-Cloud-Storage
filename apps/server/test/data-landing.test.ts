import { execFile } from 'node:child_process';
import {
  chmod,
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Volume } from '@familycloud/shared/all';
import { and, eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, blobs, nodes, storageVolumes } from '../src/db/schema';
import {
  drainVolume,
  expireUploads,
  hashBlob,
  moveLanded,
  recoverPendingWork,
} from '../src/jobs/maintenance';
import { readMediaInfo } from '../src/jobs/media-info';
import { makeOfficePreview } from '../src/jobs/office';
import { extractText } from '../src/jobs/text';
import { generateThumbnail } from '../src/jobs/thumbnail';
import { makeVideoStream } from '../src/jobs/video';
import { familySpace } from '../src/lib/space';
import { exportFiles } from '../src/modules/admin/export';
import { VOLUME_MARKER } from '../src/storage/volume-manager';
import {
  bytes,
  Client as C,
  type Client,
  createTestEnv,
  setupAdmin,
  type TestEnv,
  uploadFile,
} from './helpers';

const run = promisify(execFile);
const hasFfmpeg = await run('ffmpeg', ['-version']).then(
  () => true,
  () => false,
);

type Disk = Pick<Volume, 'id' | 'name' | 'path'>;

let env: TestEnv;
let admin: Client;
let root: string;
/** The big, slow disk, and the small, fast one new files land on. */
let disk: Disk;
let card: Disk;

const overview = async () => (await admin.get('/admin/overview')).body;
const volume = async (d: Disk): Promise<Volume> =>
  (await overview()).volumes.find((v: Volume) => v.id === d.id);
const set = async (d: Disk, body: Record<string, unknown>) => {
  const res = await admin.patch(`/admin/volumes/${d.id}`, body as never);
  expect(res.status).toBe(200);
};

async function addDisk(name: string, body: Record<string, unknown> = {}): Promise<Disk> {
  const dir = path.join(env.ctx.config.volumesRoot, name);
  await mkdir(dir);
  const added = await admin.post('/admin/volumes', { name, path: dir });
  expect(added.status).toBe(200);
  if (Object.keys(body).length) await set(added.body, body);
  return added.body;
}

beforeAll(async () => {
  env = await createTestEnv();
  const a = await setupAdmin(env);
  admin = a.client;
  root = a.me.rootNodeId;
  disk = (await overview()).volumes[0];
  card = await addDisk('card');
});
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  const usual = { capacityLimitBytes: null, reserveBytes: 0, status: 'active' };
  await set(disk, usual);
  await set(card, { ...usual, landing: true });
  await moveLanded(env.ctx);
  env.jobs.sent.length = 0;
});

let n = 0;
/** Uploads a file (its own bytes unless given). */
async function put(data: Buffer = bytes(3_000, ++n + 500), name = `file-${++n}.bin`, mime = '') {
  const up = await uploadFile(admin, root, name, data, mime ? { mimeType: mime } : {});
  expect(up.final?.status).toBe(200);
  const id = up.final!.body.node.id as string;
  return { id, blob: await blobOf(id), data };
}
async function blobOf(nodeId: string): Promise<string> {
  const [row] = await env.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId));
  return row!.blobId!;
}
const rowOf = async (blob: string) =>
  (await env.ctx.db.select().from(blobs).where(eq(blobs.id, blob)))[0];

const at = (d: Disk, blob: string) => env.ctx.volumes.blobPath(d.path, blob);
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
/** The disks that hold a copy of the file, whatever the database says. */
async function where(blob: string): Promise<string[]> {
  const all: Disk[] = (await overview()).volumes;
  const found = await Promise.all(all.map((d) => exists(at(d, blob))));
  return all.filter((_, i) => found[i]).map((d) => d.name);
}
const leftovers = async (d: Disk) =>
  (await readdir(path.join(d.path, 'tmp'))).filter((f) => f.startsWith('migrate-'));

async function expectReadable(f: { id: string; data: Buffer }) {
  const res = await admin.get(`/nodes/${f.id}/content`);
  expect(res.status).toBe(200);
  expect(Buffer.compare(res.raw.rawPayload, f.data)).toBe(0);
}
async function expectMovedTo(d: Disk, f: { id: string; blob: string; data: Buffer }) {
  expect(await where(f.blob)).toEqual([d.name]);
  expect(await rowOf(f.blob)).toMatchObject({ volumeId: d.id, movedFrom: null });
  await expectReadable(f);
}

async function whileOffline(d: Disk, run: () => Promise<unknown>) {
  const marker = path.join(d.path, VOLUME_MARKER);
  const saved = await readFile(marker);
  await rm(marker);
  env.ctx.volumes.invalidate();
  try {
    await run();
  } finally {
    await writeFile(marker, saved);
    env.ctx.volumes.invalidate();
  }
}

/** Everything logged as a warning or error meanwhile. */
async function logged(run: () => Promise<unknown>): Promise<unknown[]> {
  const { log } = env.ctx;
  const { warn, error } = log;
  const lines: unknown[] = [];
  log.warn = log.error = ((obj: unknown) => void lines.push(obj)) as typeof log.warn;
  try {
    await run();
  } finally {
    log.warn = warn;
    log.error = error;
  }
  return lines;
}

/** Runs `hook` as the mover has chosen where its (first) file goes, before it copies it. */
async function beforeCopy<T>(hook: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const vm = env.ctx.volumes;
  const pick = vm.pickVolume.bind(vm);
  vm.pickVolume = async (...args) => {
    const target = await pick(...args);
    vm.pickVolume = pick;
    await hook();
    return target;
  };
  try {
    return await run();
  } finally {
    vm.pickVolume = pick;
  }
}

/** Runs `during` in place of `sync` for each file or folder that is flushed to disk. */
async function onFlush(
  during: (file: string, sync: () => Promise<void>) => Promise<unknown>,
  run: () => Promise<unknown>,
) {
  const probe = await open(disk.path, 'r');
  const proto = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const { sync } = proto;
  proto.sync = async function (this: FileHandle) {
    await during(await readlink(`/proc/self/fd/${this.fd}`), () => sync.call(this));
  };
  try {
    await run();
  } finally {
    proto.sync = sync;
  }
}

/**
 * Runs `hook` once, while the disk is writing out the folder that a moved file was just put in:
 * the copy is there, but the database doesn't say so yet.
 */
async function whilePlacing(hook: () => Promise<unknown>, run: () => Promise<unknown>) {
  let hooked: Promise<unknown> | undefined;
  await onFlush(async (file, sync) => {
    await sync();
    if (hooked || !(await stat(file)).isDirectory()) return;
    hooked = hook();
    await hooked;
  }, run);
  expect(hooked).toBeDefined();
  await hooked; // the mover takes a check that failed in there for a disk that didn't take the file
}

/** Runs `hook` once, as a move that is done looks whether it can delete the original on `d`. */
async function whileCleaningUp(d: Disk, hook: () => Promise<unknown>, run: () => Promise<unknown>) {
  const vm = env.ctx.volumes;
  const status = vm.status.bind(vm);
  let ran = false;
  vm.status = async (v, fresh) => {
    const movedOn = fresh && v.id === d.id && (await env.ctx.db.select().from(blobs));
    if (!ran && movedOn && movedOn.some((b) => b.movedFrom === d.id)) {
      ran = true;
      await hook();
    }
    return status(v, fresh);
  };
  try {
    await run();
  } finally {
    vm.status = status;
  }
  expect(ran).toBe(true);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Fails when `work` has to wait for the disk that is being held up around this call. */
const atOnce = (work: Promise<unknown>) =>
  Promise.race([
    work,
    pause(3_000).then(() => Promise.reject(new Error('it waited for the slow disk'))),
  ]);

const diskError = (code: string) => Object.assign(new Error(code), { code });

/**
 * Unplugs `d` right after the mover has seen that it's there: what is written from then on goes
 * to the empty folder that the disk was mounted on. Gives `run` a way to plug it in again.
 */
async function unpluggedBeforeCopy(
  d: Disk,
  run: (plugIn: () => Promise<void>) => Promise<unknown>,
) {
  const vm = env.ctx.volumes;
  const status = vm.status.bind(vm);
  const away = `${d.path}-unplugged`;
  let unplugged = false;
  const plugIn = async () => {
    if (!unplugged) return;
    unplugged = false;
    await rm(d.path, { recursive: true });
    await rename(away, d.path);
    vm.invalidate();
  };
  let ran = false;
  try {
    await beforeCopy(
      async () => {
        vm.status = async (v, fresh) => {
          const rt = await status(v, fresh);
          if (fresh && v.id === d.id && !ran) {
            expect(rt.online).toBe(true);
            await rename(d.path, away);
            await mkdir(d.path);
            ran = unplugged = true;
          }
          return rt;
        };
      },
      () => run(plugIn),
    );
  } finally {
    vm.status = status;
    await plugIn();
  }
  expect(ran).toBe(true);
}

describe('where new files go', () => {
  it('to the landing disk while it has room, whatever the others have free', async () => {
    expect((await volume(disk)).landing).toBe(false);
    expect((await volume(card)).landing).toBe(true);
    await set(card, { capacityLimitBytes: 10_000 });
    expect(await where((await put(bytes(4_000))).blob)).toEqual(['card']);
    // Its limit counts what is there (4,000) and what is still being uploaded (4,000).
    const open = await admin.post('/uploads', { parentId: root, name: 'slow.bin', size: 4_000 });
    expect(await where((await put(bytes(4_000))).blob)).toEqual(['disk1']);
    await admin.del(`/uploads/${open.body.id}`);
    expect(await where((await put(bytes(4_000))).blob)).toEqual(['card']);
    // Too big for it at the best of times.
    expect(await where((await put(bytes(10_001))).blob)).toEqual(['disk1']);
  });

  it('to the others when the landing disk is paused, or full up to what it keeps free', async () => {
    await set(card, { status: 'readonly' });
    expect(await where((await put()).blob)).toEqual(['disk1']);
    await set(card, { status: 'active', reserveBytes: 1024 ** 5 });
    expect(await where((await put()).blob)).toEqual(['disk1']);
  });

  it('to the others before the landing disk is full, whatever it was told to keep free', async () => {
    const kept = (await volume(card)).reserveBytes;
    expect(kept).toBe(
      Math.min(10 * 1024 ** 3, Math.floor((await volume(card)).disk!.totalBytes * 0.05)),
    );
    // An ordinary disk keeps free what the admin chose, nothing if that's what they want.
    expect((await volume(disk)).reserveBytes).toBe(0);
    await set(card, { landing: false });
    expect((await volume(card)).reserveBytes).toBe(0);
    await set(card, { landing: true });

    const vm = env.ctx.volumes;
    const status = vm.status.bind(vm);
    const GiB = 1024 ** 3;
    vm.status = async (v, fresh) => {
      const rt = await status(v, fresh);
      if (v.id !== card.id) return rt;
      return { ...rt, disk: { totalBytes: 100 * GiB, freeBytes: 5 * GiB + 10_000 } };
    };
    try {
      expect((await volume(card)).usable!.freeBytes).toBe(10_000);
      // Uploads under way count too, so a batch of them can't fill it together.
      const open = await admin.post('/uploads', { parentId: root, name: 'slow.bin', size: 8_000 });
      expect(await where((await put(bytes(4_000))).blob)).toEqual(['disk1']);
      expect(await where((await put(bytes(1_500))).blob)).toEqual(['card']);
      await admin.del(`/uploads/${open.body.id}`);
    } finally {
      vm.status = status;
    }
  });

  it('to the others at once when the landing disk is gone, or turned read-only', async () => {
    const before = await put();
    // Gone since its status was last asked for, a second ago.
    const marker = path.join(card.path, VOLUME_MARKER);
    const saved = await readFile(marker);
    await rm(marker);
    expect(await where((await put()).blob)).toEqual(['disk1']);
    await writeFile(marker, saved);
    if (process.getuid?.() === 0) return; // root may write anywhere
    await chmod(card.path, 0o555);
    try {
      expect(await where((await put()).blob)).toEqual(['disk1']);
      await expectReadable(before);
    } finally {
      await chmod(card.path, 0o755);
    }
  });

  it('network-drive saves land there too', async () => {
    const pass = (await admin.post('/auth/app-passwords', { name: 'PC', password: admin.password }))
      .body;
    const res = await env.app.inject({
      method: 'PUT',
      url: '/dav/My%20Files/saved.txt',
      headers: {
        authorization: `Basic ${Buffer.from(`${pass.username}:${pass.password}`).toString('base64')}`,
      },
      payload: Buffer.from('from the network drive'),
    });
    expect(res.statusCode).toBe(201);
    const [node] = await env.ctx.db.select().from(nodes).where(eq(nodes.name, 'saved.txt'));
    expect(await where(node!.blobId!)).toEqual(['card']);
    expect(env.jobs.take('move-landed')).toHaveLength(1);
  });

  it('never moves from a disk being emptied to the landing disk', async () => {
    const old = await addDisk('old');
    await set(disk, { status: 'readonly' });
    await set(card, { status: 'readonly' });
    const f = await put();
    expect(await where(f.blob)).toEqual(['old']);
    await set(card, { status: 'active' });
    // Only the landing disk takes files: it is no place to empty a disk onto.
    expect((await admin.post(`/admin/volumes/${old.id}/drain`)).status).toBe(409);
    await set(disk, { status: 'active' });
    expect((await admin.post(`/admin/volumes/${old.id}/drain`)).status).toBe(200);
    await drainVolume(env.ctx, old.id);
    await expectMovedTo(disk, f);
  });
});

describe('moving on from the landing disk', () => {
  it('is queued by an upload that landed there, and moves the file with its bytes intact', async () => {
    const f = await put(bytes(2_500_000, 7));
    expect(env.jobs.take('move-landed')).toHaveLength(1);
    expect(await where(f.blob)).toEqual(['card']);
    await expectReadable(f);
    const used = (await admin.get('/auth/storage')).body.usedBytes;

    await moveLanded(env.ctx);
    await expectMovedTo(disk, f);
    expect((await admin.get('/auth/storage')).body.usedBytes).toBe(used);
    expect(await leftovers(disk)).toEqual([]);
    // Its checksum is on record now, and the hash job agrees.
    const { sha256 } = (await rowOf(f.blob))!;
    await env.ctx.db.update(blobs).set({ sha256: null }).where(eq(blobs.id, f.blob));
    await hashBlob(env.ctx, f.blob);
    expect((await rowOf(f.blob))!.sha256).toBe(sha256);

    // Not on every upload of an install that doesn't use this.
    await set(card, { landing: false, status: 'readonly' });
    await put();
    await recoverPendingWork(env.ctx);
    expect(env.jobs.take('move-landed')).toEqual([]);
  });

  it('moves what was on the disk before the switch was on, and stops when it is off', async () => {
    await set(card, { landing: false });
    await set(disk, { status: 'readonly' });
    const files = [await put(), await put(), await put()];
    await set(disk, { status: 'active' });
    await moveLanded(env.ctx);
    for (const f of files) expect(await where(f.blob)).toEqual(['card']);

    await set(card, { landing: true });
    expect(env.jobs.take('move-landed')).toHaveLength(1);
    // Switched off again while the first of them is under way.
    await beforeCopy(
      () => set(card, { landing: false }),
      () => moveLanded(env.ctx),
    );
    const places = await Promise.all(files.map((f) => where(f.blob)));
    expect(places.flat().sort()).toEqual(['card', 'card', 'disk1']);
    for (const f of files) await expectReadable(f);
    await set(card, { landing: true });
    await moveLanded(env.ctx);
    for (const f of files) await expectMovedTo(disk, f);
  });

  it('runs one at a time', async () => {
    const f = await put();
    await beforeCopy(
      async () => {
        const other = await put();
        await moveLanded(env.ctx); // as when the queue starts the job again
        expect(await where(other.blob)).toEqual(['card']);
      },
      () => moveLanded(env.ctx),
    );
    await expectMovedTo(disk, f);
  });

  it('leaves files where they are, quietly, while the other disk is away; then catches up', async () => {
    const files = [await put(), await put()];
    env.jobs.sent.length = 0;
    await whileOffline(disk, async () => {
      expect(await logged(() => moveLanded(env.ctx))).toEqual([]);
      for (const f of files) {
        expect(await where(f.blob)).toEqual(['card']);
        await expectReadable(f);
      }
      const later = await put();
      expect(await where(later.blob)).toEqual(['card']);
      files.push(later);
    });
    env.jobs.sent.length = 0;
    await recoverPendingWork(env.ctx); // hourly, and when the worker starts
    expect(env.jobs.take('move-landed')).toHaveLength(1);
    await moveLanded(env.ctx);
    for (const f of files) await expectMovedTo(disk, f);
  });

  it('moves what still fits on a full disk, and the rest once there is room', async () => {
    const big = await put(bytes(9_000, 3));
    const small = await put(bytes(2_000, 4));
    await set(disk, { capacityLimitBytes: (await volume(disk)).usedByAppBytes + 5_000 });
    expect(await logged(() => moveLanded(env.ctx))).toEqual([]);
    expect(await where(big.blob)).toEqual(['card']);
    await expectReadable(big);
    await expectMovedTo(disk, small);
    await set(disk, { capacityLimitBytes: null });
    await moveLanded(env.ctx);
    await expectMovedTo(disk, big);
  });

  it('a file it cannot read holds up no other, and is logged once, not on every upload', async () => {
    const lost = await put();
    await rm(at(card, lost.blob));
    const f = await put();
    expect(await logged(() => moveLanded(env.ctx))).toHaveLength(1);
    await expectMovedTo(disk, f);
    const next = await put();
    expect(await logged(() => moveLanded(env.ctx))).toEqual([]);
    await expectMovedTo(disk, next);
    await admin.del(`/nodes/${lost.id}`);
    await admin.del(`/trash/${lost.id}`);
  });

  it('keeps the original when it reads differently from when it was uploaded', async () => {
    const f = await put();
    await hashBlob(env.ctx, f.blob);
    const misread = Buffer.from(f.data);
    misread[100]! ^= 1;
    await writeFile(at(card, f.blob), misread);
    expect(await logged(() => moveLanded(env.ctx))).toHaveLength(1);
    expect(await where(f.blob)).toEqual(['card']);
    expect(await leftovers(disk)).toEqual([]);

    // Giving up the disk takes it along, and says so in the security log.
    const spare = await addDisk('spare', { status: 'readonly' });
    await env.ctx.db.update(blobs).set({ volumeId: spare.id }).where(eq(blobs.id, f.blob));
    await mkdir(path.dirname(at(spare, f.blob)), { recursive: true });
    await writeFile(at(spare, f.blob), misread);
    await rm(at(card, f.blob));
    expect((await admin.post(`/admin/volumes/${spare.id}/drain`)).status).toBe(200);
    await drainVolume(env.ctx, spare.id);
    expect(await where(f.blob)).toEqual(['disk1']);
    const mismatches = await env.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'blob.checksum_mismatch'), eq(auditLog.targetId, f.blob)));
    expect(mismatches).toHaveLength(1);
  });

  it('reports a damaged file once when it goes along from a disk being given up', async () => {
    const worn = await addDisk('worn');
    await set(card, { status: 'readonly' });
    await set(disk, { status: 'readonly' });
    const changed = await put();
    await hashBlob(env.ctx, changed.blob);
    await writeFile(at(worn, changed.blob), bytes(changed.data.length, 79));
    // Cut short before its checksum was taken: the job that takes it has reported it already.
    const cut = await put();
    await truncate(at(worn, cut.blob), 1_000);
    await hashBlob(env.ctx, cut.blob);
    await set(disk, { status: 'active' });
    expect(await logged(() => drain(worn))).toHaveLength(2);
    for (const f of [changed, cut]) {
      const reports = await env.ctx.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.action, 'file.damaged'), eq(auditLog.targetId, f.id)));
      expect(reports).toHaveLength(1);
      expect(await rowOf(f.blob)).toMatchObject({ volumeId: disk.id, damage: 'changed' });
    }
    expect((await rowOf(cut.blob))!.sha256).toBeNull();
  });

  it('with only a landing disk, files stay on it and it counts as the family’s room', async () => {
    await set(disk, { status: 'readonly' });
    await set(card, { capacityLimitBytes: 50_000 });
    const f = await put(bytes(8_000));
    expect(await logged(() => moveLanded(env.ctx))).toEqual([]);
    expect(await where(f.blob)).toEqual(['card']);
    await expectReadable(f);
    const o = await overview();
    expect(o.totals.usableFreeBytes).toBe(42_000);
    expect((await admin.get('/auth/storage')).body.availableBytes).toBe(42_000);
    expect(o.warnings).toContainEqual(expect.stringContaining('no other disk is taking files'));
  });
});

describe('room for the family', () => {
  it('leaves out the landing disk, and what waits there is taken off the others', async () => {
    await set(disk, { capacityLimitBytes: (await volume(disk)).usedByAppBytes + 100_000 });
    await set(card, { capacityLimitBytes: 50_000 });
    const figures = async () => {
      const { totals, warnings } = await overview();
      const { availableBytes, usedBytes } = (await admin.get('/auth/storage')).body;
      expect(totals.usableFreeBytes).toBe(availableBytes);
      // What everyone stores plus what still fits: moving a file changes neither.
      expect(totals.familyCapacityBytes).toBe(usedBytes + availableBytes);
      expect(warnings.join()).not.toContain('no other disk');
      return availableBytes;
    };
    expect(await figures()).toBe(100_000);
    const f = await put(bytes(4_000));
    expect(await volume(card)).toMatchObject({ usedByAppBytes: 4_000, blobCount: 1 });
    expect(await figures()).toBe(96_000);
    await moveLanded(env.ctx);
    await expectMovedTo(disk, f);
    expect(await figures()).toBe(96_000);
  });

  it('on separate disks, only counts those that files settle on', () => {
    const a = {
      status: 'active' as const,
      landing: false,
      online: true,
      dev: 1,
      storedBytes: 10,
      usable: { totalBytes: 110, freeBytes: 100 },
    };
    const small = { ...a, landing: true, dev: 2, usable: { totalBytes: 40, freeBytes: 30 } };
    expect(familySpace([small, a])).toEqual({ totalBytes: 110, freeBytes: 90 });
    // The big one is away: until it's back, new files fit on the landing disk only.
    expect(familySpace([small, { ...a, online: false }])).toEqual({
      totalBytes: 40,
      freeBytes: 30,
    });
    // Two folders on one disk add no room.
    expect(familySpace([a, a])).toEqual({ totalBytes: 110, freeBytes: 100 });
  });
});

/** The file moves on right after `run` has looked up where it is, before it opens it. */
async function movedAfterLookup<T>(
  lookup: 'blobFile' | 'readableBlobFile',
  run: () => Promise<T>,
): Promise<T> {
  const vm = env.ctx.volumes;
  const original = vm[lookup].bind(vm);
  let moved = false;
  vm[lookup] = async (blob) => {
    const file = await original(blob);
    if (!moved) {
      moved = true;
      await moveLanded(env.ctx);
      expect(await exists(file)).toBe(false);
    }
    return file;
  };
  try {
    return await run();
  } finally {
    vm[lookup] = original;
    expect(moved).toBe(true);
  }
}

describe('a file that moves just as it is used', () => {
  it('is downloaded all the same: whole, in part, through a link and in a zip', async () => {
    const whole = await put();
    await movedAfterLookup('blobFile', () => expectReadable(whole));

    const part = await put();
    const range = await movedAfterLookup('blobFile', () =>
      admin.get(`/nodes/${part.id}/content`, { range: 'bytes=1000-1999' }),
    );
    expect(range.status).toBe(206);
    expect(Buffer.compare(range.raw.rawPayload, part.data.subarray(1000, 2000))).toBe(0);

    const shared = await put();
    const link = await admin.post(`/nodes/${shared.id}/links`, {});
    const token = String(link.body.url).split('/s/')[1]!;
    const guest = await movedAfterLookup('blobFile', () =>
      new C(env.app).get(`/public/links/${token}/content/${shared.id}`),
    );
    expect(guest.status).toBe(200);
    expect(Buffer.compare(guest.raw.rawPayload, shared.data)).toBe(0);

    // The zip lists both files first and opens them one by one: both have moved by then.
    const two = [await put(), await put()];
    const zip = await movedAfterLookup('blobFile', () =>
      admin.get(`/zip?ids=${two.map((f) => f.id).join(',')}`),
    );
    expect(zip.status).toBe(200);
    for (const f of two) expect(zip.raw.rawPayload.includes(f.data)).toBe(true);
  });

  it('keeps being sent when it moves in the middle of a download', async () => {
    const f = await put();
    const fh = await env.ctx.volumes.openBlob({ id: f.blob, volumeId: card.id });
    await moveLanded(env.ctx);
    expect(Buffer.compare(await fh.readFile(), f.data)).toBe(0);
    await fh.close();
    await expectMovedTo(disk, f);
  });

  it('is exported and checksummed', async () => {
    const f = await put(undefined, 'exported.bin');
    const out = path.join(env.dataDir, 'export');
    const res = await movedAfterLookup('blobFile', () => exportFiles(env.ctx, out));
    expect(res.failed).toEqual([]);
    const copy = await readFile(path.join(out, 'admin@example.com', 'exported.bin'));
    expect(Buffer.compare(copy, f.data)).toBe(0);

    const g = await put();
    await env.ctx.db.update(blobs).set({ sha256: 'unread' }).where(eq(blobs.id, f.blob));
    await movedAfterLookup('blobFile', () => hashBlob(env.ctx, g.blob));
    expect((await rowOf(g.blob))!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  const photo = () =>
    sharp({ create: { width: 40, height: 30, channels: 3, background: '#22c55e' } })
      .jpeg()
      .toBuffer();

  /** The job gives way to its retry instead of recording the file as unreadable. */
  async function expectRetried(
    f: { blob: string },
    job: (ctx: TestEnv['ctx'], blob: string) => Promise<void>,
    status: 'thumbStatus' | 'infoStatus' | 'textStatus' | 'previewStatus' | 'streamStatus',
    done = 'ready',
  ) {
    expect((await rowOf(f.blob))![status]).toBe('pending');
    await movedAfterLookup('readableBlobFile', () =>
      expect(job(env.ctx, f.blob)).rejects.toThrow(),
    );
    expect((await rowOf(f.blob))![status]).toBe('pending');
    await job(env.ctx, f.blob);
    expect((await rowOf(f.blob))![status]).toBe(done);
  }

  it('still gets its thumbnail, date and words', async () => {
    await expectRetried(await put(await photo(), 'a.jpg'), generateThumbnail, 'thumbStatus');
    await expectRetried(await put(await photo(), 'b.jpg'), readMediaInfo, 'infoStatus');
    await expectRetried(await put(Buffer.from('lighthouse'), 'c.txt'), extractText, 'textStatus');
  });

  it('still gets its office preview', async () => {
    // Stands in for LibreOffice: opens its input by path, and "converts" it by copying it.
    const soffice = path.join(env.dataDir, 'soffice');
    await writeFile(
      soffice,
      '#!/bin/sh\nfor f; do case "$f" in */document.*) in=$f;; esac; done\ncp "$in" "$(dirname "$in")/document.pdf"\n',
    );
    await chmod(soffice, 0o755);
    const before = process.env.SOFFICE_BIN;
    process.env.SOFFICE_BIN = soffice;
    try {
      const f = await put(Buffer.from('{\\rtf1 hello}'), 'd.rtf', 'application/rtf');
      await expectRetried(f, makeOfficePreview, 'previewStatus');
    } finally {
      if (before === undefined) delete process.env.SOFFICE_BIN;
      else process.env.SOFFICE_BIN = before;
    }
  });

  it.skipIf(!hasFfmpeg)('still gets its streaming copy', async () => {
    const file = path.join(env.dataDir, 'clip.mp4');
    const source = ['-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1'];
    await run('ffmpeg', ['-loglevel', 'error', ...source, '-pix_fmt', 'yuv420p', '-y', file]);
    const f = await put(await readFile(file), 'e.mp4', 'video/mp4');
    await expectRetried(f, makeVideoStream, 'streamStatus', 'original');

    // A video to convert is opened twice: it moves in between.
    await run('ffmpeg', ['-loglevel', 'error', ...source, '-c:v', 'mpeg4', '-y', file]);
    const g = await put(await readFile(file), 'f.mp4', 'video/mp4');
    const bin = path.join(env.dataDir, 'bin');
    await mkdir(bin);
    const real = (await run('which', ['ffmpeg'])).stdout.trim();
    await writeFile(
      path.join(bin, 'ffmpeg'),
      `#!/bin/sh\ntouch ${bin}/started\nwhile [ ! -e ${bin}/go ]; do sleep 0.05; done\nexec ${real} "$@"\n`,
    );
    await chmod(path.join(bin, 'ffmpeg'), 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    try {
      const converted = makeVideoStream(env.ctx, g.blob).then(
        () => 'recorded',
        () => 'to be retried',
      );
      await vi.waitFor(() => stat(path.join(bin, 'started')), { timeout: 10_000 });
      await moveLanded(env.ctx);
      await writeFile(path.join(bin, 'go'), '');
      expect(await converted).toBe('to be retried');
    } finally {
      process.env.PATH = before;
    }
    expect((await rowOf(g.blob))!.streamStatus).toBe('pending');
    await makeVideoStream(env.ctx, g.blob);
    expect((await rowOf(g.blob))!.streamStatus).toBe('ready');
  });

  it('a file that really is damaged is still recorded as such', async () => {
    const f = await put(Buffer.from('not a photo'), 'bad.jpg');
    await generateThumbnail(env.ctx, f.blob);
    expect((await rowOf(f.blob))!.thumbStatus).toBe('failed');
  });
});

const drain = async (d: Disk) => {
  expect((await admin.post(`/admin/volumes/${d.id}/drain`)).status).toBe(200);
  await drainVolume(env.ctx, d.id);
  expect((await volume(d)).status).toBe('retired');
};

describe('a file that changes while it is being moved', () => {
  const purge = async (id: string) => {
    expect((await admin.del(`/nodes/${id}`)).status).toBe(200);
    expect((await admin.del(`/trash/${id}`)).status).toBe(200);
  };

  it('deleted for good: no copy is left on any disk, and nothing is logged', async () => {
    const early = await put();
    const quiet = await logged(() =>
      beforeCopy(
        () => purge(early.id),
        () => moveLanded(env.ctx),
      ),
    );
    expect(quiet).toEqual([]);
    expect(await where(early.blob)).toEqual([]);

    for (const during of [
      (f: { id: string }) =>
        whilePlacing(
          () => purge(f.id),
          () => moveLanded(env.ctx),
        ),
      (f: { id: string }) =>
        whileCleaningUp(
          card,
          () => purge(f.id),
          () => moveLanded(env.ctx),
        ),
    ]) {
      const f = await put();
      expect(await logged(() => during(f))).toEqual([]);
      expect(await rowOf(f.blob)).toBeUndefined();
      expect(await where(f.blob)).toEqual([]);
    }
    expect(await leftovers(disk)).toEqual([]);
  });

  it('saved over: both the new contents and the version kept of the old are there', async () => {
    const f = await put(bytes(3_000, 91), 'letter.bin');
    const next = bytes(3_100, 92);
    await whilePlacing(
      async () => {
        const up = await uploadFile(admin, root, 'letter.bin', next, { onConflict: 'replace' });
        expect(up.final!.body.node.id).toBe(f.id);
      },
      () => moveLanded(env.ctx),
    );
    await moveLanded(env.ctx);
    await expectMovedTo(disk, { id: f.id, blob: await blobOf(f.id), data: next });
    expect(await where(f.blob)).toEqual(['disk1']);
    const [version] = (await admin.get(`/nodes/${f.id}/versions`)).body.items;
    const old = await admin.get(`/nodes/${f.id}/versions/${version.id}/content`);
    expect(Buffer.compare(old.raw.rawPayload, f.data)).toBe(0);
  });

  it('copied: the copy shares its bytes wherever they are', async () => {
    const f = await put();
    let copy = '';
    await whilePlacing(
      async () => {
        copy = await uploadFileAgain(f);
      },
      () => moveLanded(env.ctx),
    );
    await expectMovedTo(disk, f);
    expect(await blobOf(copy)).toBe(f.blob);
    await purge(f.id);
    await expectMovedTo(disk, { ...f, id: copy });
  });

  /** An instant upload of the same bytes. */
  async function uploadFileAgain(f: { blob: string; data: Buffer }): Promise<string> {
    await hashBlob(env.ctx, f.blob);
    const { sha256 } = (await rowOf(f.blob))!;
    const res = await admin.post('/uploads/instant', {
      parentId: root,
      name: `again-${++n}.bin`,
      size: f.data.length,
      sha256: sha256!,
    });
    expect(res.status).toBe(200);
    return res.body.node.id;
  }

  it('moved by "Move files off & retire" at the same time: it ends up in one place', async () => {
    const other = await addDisk('other', { status: 'readonly' });
    await set(card, { status: 'readonly' });
    for (const [i, to] of [disk, other].entries()) {
      const second = await addDisk(`card-${i}`, { landing: true });
      const f = await put();
      expect(await where(f.blob)).toEqual([second.name]);
      // The mover has its copy on disk1 when the drain starts: to that same disk, or to another
      // one, now that disk1 is paused.
      let draining = Promise.resolve();
      await whilePlacing(
        async () => {
          await set(disk, { status: to === disk ? 'active' : 'readonly' });
          await set(other, { status: to === other ? 'active' : 'readonly' });
          draining = drain(second);
          await pause(300);
        },
        () => moveLanded(env.ctx),
      );
      await draining;
      await expectMovedTo(to, f);
      expect(await leftovers(disk)).toEqual([]);
      await set(disk, { status: 'active' });
      await set(other, { status: 'readonly' });
    }
  });

  it('moved back while the first move is still cleaning up: that never takes the last copy', async () => {
    const mid = await addDisk('mid');
    await set(disk, { status: 'readonly' });
    const f = await put();
    expect(await where(f.blob)).toEqual(['card']);
    let draining = Promise.resolve();
    await whileCleaningUp(
      card,
      async () => {
        await set(card, { landing: false });
        draining = drain(mid);
        await pause(300);
      },
      () => moveLanded(env.ctx),
    );
    await draining;
    await expectMovedTo(card, f);
  });

  it('never ends up on a disk that was emptied and retired meanwhile', async () => {
    await set(disk, { status: 'readonly' });
    const outgoing = await addDisk('outgoing');
    const f = await put();
    await whilePlacing(
      async () => {
        await set(disk, { status: 'active' });
        await drain(outgoing);
      },
      () => moveLanded(env.ctx),
    );
    await expectMovedTo(disk, f);

    // Nor when the admin's click is being saved just as the file is about to be recorded there.
    await set(disk, { status: 'readonly' });
    const next = await addDisk('outgoing-2');
    const g = await put();
    let saved: Promise<unknown> = Promise.resolve();
    await whilePlacing(
      async () => {
        await set(disk, { status: 'active' });
        await new Promise<void>((clicked) => {
          saved = env.ctx.db.transaction(async (tx) => {
            await tx
              .update(storageVolumes)
              .set({ status: 'draining' })
              .where(eq(storageVolumes.id, next.id));
            clicked();
            await pause(300);
          });
        });
      },
      () => moveLanded(env.ctx),
    );
    await saved;
    await expectMovedTo(disk, g);
    await drainVolume(env.ctx, next.id);
    expect((await volume(next)).status).toBe('retired');
  });
});

describe('a disk that takes a minute to write something out', () => {
  /** What the family does meanwhile, also with the file that is being moved. */
  const useTheCloud = async (moving: { id: string }) => {
    const vm = env.ctx.volumes;
    const status = vm.status.bind(vm);
    // The slow disk doesn't even say how full it is.
    vm.status = (v, fresh) => (v.id === disk.id ? new Promise(() => {}) : status(v, fresh));
    try {
      expect((await admin.del(`/nodes/${moving.id}`)).status).toBe(200);
      expect((await admin.del(`/trash/${moving.id}`)).status).toBe(200);
      const f = await put();
      await expectReadable(f);
      expect((await admin.get(`/nodes/${root}/children`)).status).toBe(200);
    } finally {
      vm.status = status;
    }
  };

  it('holds up no one else while a file is put in place', async () => {
    const f = await put();
    await whilePlacing(
      () => atOnce(useTheCloud(f)),
      () => moveLanded(env.ctx),
    );
    expect(await where(f.blob)).toEqual([]);
  });

  it('keeps no transaction open meanwhile, so a database that restarts interrupts nothing', async () => {
    const f = await put();
    await whilePlacing(
      async () => {
        const [open] = await env.ctx.db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND xact_start IS NOT NULL AND pid <> pg_backend_pid()
              AND backend_type = 'client backend'`, // not an autovacuum that happens to be running
        );
        expect(open!.n).toBe(0);
        await env.ctx.db.execute(
          sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid()`,
        );
        await pause(200); // by when the server has noticed
      },
      () => moveLanded(env.ctx),
    );
    await expectMovedTo(disk, f);
  });

  it('nor while the original is deleted', async () => {
    const f = await put();
    await whileCleaningUp(
      card,
      () => atOnce(useTheCloud(f)),
      () => moveLanded(env.ctx),
    );
    expect(await where(f.blob)).toEqual([]);
  });
});

describe('a disk that is failing', () => {
  const later = async (run: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };

  it('unplugged just before the copy: the original stays, and nothing is left behind', async () => {
    const f = await put();
    await unpluggedBeforeCopy(disk, async (plugIn) => {
      expect(await logged(() => moveLanded(env.ctx))).toEqual([]);
      expect(await exists(at(disk, f.blob))).toBe(false);
      await plugIn();
    });
    expect(await where(f.blob)).toEqual(['card']);
    expect(await rowOf(f.blob)).toMatchObject({ volumeId: card.id, movedFrom: null });
    await expectReadable(f);
    await moveLanded(env.ctx);
    await expectMovedTo(disk, f);
  });

  it('unplugged, and plugged in again before the copy was done: the original stays too', async () => {
    const f = await put();
    const errors = await logged(() =>
      unpluggedBeforeCopy(disk, (plugIn) =>
        onFlush(
          async (file, sync) => {
            await sync();
            if (path.basename(file) === 'blobs') await plugIn();
          },
          () => moveLanded(env.ctx),
        ),
      ),
    );
    expect(errors).toHaveLength(1);
    expect(await where(f.blob)).toEqual(['card']);
    expect(await rowOf(f.blob)).toMatchObject({ volumeId: card.id, movedFrom: null });
    await expectReadable(f);
    await later(() => moveLanded(env.ctx));
    await expectMovedTo(disk, f);
  });

  it('a copy that reads back differently is thrown away, and the original kept', async () => {
    const f = await put();
    const errors = await logged(() =>
      onFlush(
        async (file, sync) => {
          await sync();
          if (file.includes('migrate-')) await writeFile(file, bytes(f.data.length, 77));
        },
        () => moveLanded(env.ctx),
      ),
    );
    expect(errors).toHaveLength(1);
    expect(await where(f.blob)).toEqual(['card']);
    expect(await rowOf(f.blob)).toMatchObject({ volumeId: card.id, movedFrom: null });
    expect(await leftovers(disk)).toEqual([]);
    await expectReadable(f);
    await later(() => moveLanded(env.ctx));
    await expectMovedTo(disk, f);
  });

  it('one file it does not take holds up no other', async () => {
    const files = [await put(), await put(), await put()];
    const refused = files[0]!;
    const errors = await logged(() =>
      onFlush(
        async (file, sync) => {
          if (file.includes(refused.blob)) throw diskError('EIO');
          await sync();
        },
        () => moveLanded(env.ctx),
      ),
    );
    expect(errors).toHaveLength(1);
    expect(await where(refused.blob)).toEqual(['card']);
    await expectReadable(refused);
    for (const f of files.slice(1)) await expectMovedTo(disk, f);
    await later(() => moveLanded(env.ctx));
    await expectMovedTo(disk, refused);
  });

  it('is left alone after a few files, and the job tries again later', async () => {
    const files = [await put(), await put(), await put(), await put(), await put()];
    const errors = await logged(() =>
      onFlush(
        () => Promise.reject(diskError('EIO')),
        () => expect(moveLanded(env.ctx)).rejects.toThrow('could not write the copy'),
      ),
    );
    expect(errors).toHaveLength(3);
    for (const f of files) expect(await where(f.blob)).toEqual(['card']);
    await later(() => moveLanded(env.ctx));
    for (const f of files) await expectMovedTo(disk, f);
  });
});

describe('a move cut off part way', () => {
  const killed = new Error('killed');

  it('while copying: the file is moved again, and the partial copy swept up in time', async () => {
    const f = await put();
    const partial = path.join(disk.path, 'tmp', `migrate-${f.blob}-cut-off`);
    await writeFile(partial, f.data.subarray(0, 100));
    await moveLanded(env.ctx);
    await expectMovedTo(disk, f);
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(partial, old, old);
    await expireUploads(env.ctx);
    expect(await leftovers(disk)).toEqual([]);
  });

  it('with the copy in place but not recorded: the original counts until it is moved again', async () => {
    const cutOff = async () => {
      const f = await put();
      const { db, volumes: vm } = env.ctx;
      const { transaction } = db;
      const assertOnline = vm.assertOnline.bind(vm);
      db.transaction = (body) =>
        transaction.call(db, async (tx) => {
          await body(tx);
          vm.assertOnline = () => Promise.reject(killed); // nothing gets tidied up either
          throw killed;
        }) as never;
      try {
        await expect(moveLanded(env.ctx)).rejects.toBe(killed);
      } finally {
        db.transaction = transaction;
        vm.assertOnline = assertOnline;
      }
      expect((await where(f.blob)).sort()).toEqual(['card', 'disk1']);
      expect(await rowOf(f.blob)).toMatchObject({ volumeId: card.id, movedFrom: null });
      await expectReadable(f);
      return f;
    };
    const f = await cutOff();
    await moveLanded(env.ctx);
    await expectMovedTo(disk, f);

    // Deleted before that happens: the copy nobody recorded goes too.
    const gone = await cutOff();
    await admin.del(`/nodes/${gone.id}`);
    await admin.del(`/trash/${gone.id}`);
    expect(await where(gone.blob)).toEqual([]);
  });

  it('before the original was deleted: that happens later, even if its disk was away', async () => {
    const cutOff = async () => {
      const f = await put();
      await whileCleaningUp(
        card,
        () => Promise.reject(killed),
        () => moveLanded(env.ctx),
      );
      expect((await where(f.blob)).sort()).toEqual(['card', 'disk1']);
      expect(await rowOf(f.blob)).toMatchObject({ volumeId: disk.id, movedFrom: card.id });
      await expectReadable(f);
      return f;
    };
    const f = await cutOff();
    await whileOffline(card, () => recoverPendingWork(env.ctx));
    expect((await where(f.blob)).sort()).toEqual(['card', 'disk1']);
    await recoverPendingWork(env.ctx);
    await expectMovedTo(disk, f);

    // Never the last copy, whatever happened to the other disk meanwhile.
    const g = await cutOff();
    await rm(at(disk, g.blob));
    await recoverPendingWork(env.ctx);
    expect(await where(g.blob)).toEqual(['card']);
    await writeFile(at(disk, g.blob), g.data);
    await recoverPendingWork(env.ctx);
    await expectMovedTo(disk, g);
  });

  it('a database restored from before the move finds the file again', async () => {
    const f = await put();
    await moveLanded(env.ctx);
    // As the backup has it.
    await env.ctx.db.update(blobs).set({ volumeId: card.id }).where(eq(blobs.id, f.blob));
    expect((await admin.get(`/nodes/${f.id}/content`)).status).toBe(500);
    expect(await logged(() => moveLanded(env.ctx))).toEqual([]);
    await expectMovedTo(disk, f);
  });

  it('but takes no other file for it, and none while its own disk just has trouble', async () => {
    const f = await put();
    await hashBlob(env.ctx, f.blob);
    await mkdir(path.dirname(at(disk, f.blob)), { recursive: true });
    const hidden = path.dirname(at(card, f.blob));
    if (process.getuid?.() !== 0) {
      await writeFile(at(disk, f.blob), f.data);
      await chmod(hidden, 0o000);
      expect(await logged(() => moveLanded(env.ctx))).toHaveLength(1);
      await chmod(hidden, 0o755);
      expect((await rowOf(f.blob))!.volumeId).toBe(card.id);
    }
    const g = await put();
    await hashBlob(env.ctx, g.blob);
    await mkdir(path.dirname(at(disk, g.blob)), { recursive: true });
    await writeFile(at(disk, g.blob), bytes(g.data.length, 78));
    await rm(at(card, g.blob));
    expect(await logged(() => moveLanded(env.ctx))).toHaveLength(1);
    expect((await rowOf(g.blob))!.volumeId).toBe(card.id);
    for (const { id } of [f, g]) {
      await admin.del(`/nodes/${id}`);
      await admin.del(`/trash/${id}`);
    }
  });
});

it.skipIf(process.platform !== 'linux')(
  'the copy and its name are flushed to disk before the original goes',
  async () => {
    const f = await put();
    const dst = at(disk, f.blob);
    const probe = await open(disk.path, 'r');
    const proto = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const { sync } = proto;
    const flushed: string[] = [];
    proto.sync = async function (this: FileHandle) {
      const file = await readlink(`/proc/self/fd/${this.fd}`);
      expect(await exists(at(card, f.blob))).toBe(true);
      expect((await rowOf(f.blob))!.volumeId).toBe(card.id);
      // A directory only counts once the new name is in it.
      if (file === path.dirname(dst)) expect(await exists(dst)).toBe(true);
      flushed.push(file.replace(/migrate-.*/, 'copy'));
      return sync.call(this);
    };
    try {
      await moveLanded(env.ctx);
    } finally {
      proto.sync = sync;
    }
    const folder = path.dirname(dst);
    expect(flushed).toEqual([
      path.join(disk.path, 'tmp', 'copy'),
      folder,
      path.dirname(folder),
      path.join(disk.path, 'blobs'),
    ]);
    await expectMovedTo(disk, f);
  },
);
