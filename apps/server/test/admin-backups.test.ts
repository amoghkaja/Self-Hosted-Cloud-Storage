import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type BackupHealth, DEFAULT_SETTINGS } from '@familycloud/shared/all';
import { isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alerts } from '../src/db/schema';
import { backupHealth, readBackups } from '../src/lib/backups';
import { checkHealth } from '../src/lib/health';
import { type Client, createTestEnv, setupAdmin, type TestEnv } from './helpers';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let env: TestEnv;
let admin: Client;
/** A checkout with only the scripts, so that this machine's own deploy/.env plays no part. */
let checkout: string;
/** STORAGE_ROOT, with the app's own cache folder in it. */
let storage: string;
let reports: string;

beforeAll(async () => {
  env = await createTestEnv();
  admin = (await setupAdmin(env)).client;
  checkout = await mkdtemp(path.join(tmpdir(), 'fc-backup-'));
  storage = path.join(checkout, 'storage');
  await mkdir(path.join(storage, 'volumes'), { recursive: true });
  await mkdir(path.join(checkout, 'deploy'));
  await mkdir(path.join(checkout, 'bin'));
  await cp(path.join(import.meta.dirname, '../../../scripts'), path.join(checkout, 'scripts'), {
    recursive: true,
  });
  // The database copy and restic, as this test wants them to go.
  await writeFile(
    path.join(checkout, 'bin/docker'),
    '#!/bin/sh\n[ -z "$DB_HANGS" ] || { echo started >&2; sleep 60; }\n[ -z "$DB_FAILS" ] || exit 1\necho PGDMP\n',
    { mode: 0o755 },
  );
  await writeFile(
    path.join(checkout, 'bin/restic'),
    '#!/bin/sh\n[ "$1" = "$RESTIC_FAILS" ] && exit 1\nexit 0\n',
    { mode: 0o755 },
  );
  env.ctx.config.cacheDir = path.join(storage, 'cache');
  reports = path.join(storage, 'cache/backup');
});
afterAll(async () => {
  await env.close();
  await rm(checkout, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const folder of ['cache', 'backups']) {
    await rm(path.join(storage, folder), { recursive: true, force: true });
  }
  await mkdir(path.join(storage, 'cache'));
  await env.ctx.db.delete(alerts);
});

function start(script: string, args: string[] = [], vars: Record<string, string> = {}) {
  return spawn(path.join(checkout, 'scripts', script), args, {
    env: {
      PATH: `${path.join(checkout, 'bin')}:${process.env.PATH}`,
      HOME: checkout,
      STORAGE_ROOT: storage,
      ...vars,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const ended = async (child: ChildProcess) => {
  child.stdout?.resume();
  child.stderr?.resume();
  const [code] = await once(child, 'close');
  return code as number;
};
const run = (...args: Parameters<typeof start>) => ended(start(...args));
const report = (...args: string[]) => run('backup-report.sh', args);
const RESTIC = { RESTIC_REPOSITORY: 'b2:bucket:familycloud', RESTIC_PASSWORD: 'test-only' };

const health = async () => (await admin.get('/admin/health')).body.backups as BackupHealth;
async function openKinds() {
  await checkHealth(env.ctx);
  const open = await env.ctx.db.select().from(alerts).where(isNull(alerts.resolvedAt));
  return open.map((a) => `${a.kind}:${a.subject}`).sort();
}
/** A report as if made some time ago. */
async function put(name: string, over: object = {}) {
  await mkdir(reports, { recursive: true });
  const at = { format: 1, at: ago(HOUR), covers: 'everything', problem: '' };
  await writeFile(path.join(reports, name), JSON.stringify({ ...at, ...over }));
}

// flock and mv -T are Linux tools, like the servers these scripts are for.
describe.skipIf(process.platform !== 'linux')('scripts/backup-report.sh', () => {
  it('tells the app how any backup went', async () => {
    expect(await report('ok', '--name', 'my-nas')).toBe(0);
    const h = await health();
    expect(h).toMatchObject({ covers: 'everything', overdue: false });
    expect(Date.now() - Date.parse(h.lastAt!)).toBeLessThan(60_000);
    expect(h.sources).toMatchObject([{ name: 'my-nas', failed: null }]);
    expect(await openKinds()).toEqual([]);
  });

  it('passes on what went wrong as text, whatever is in it', async () => {
    const problem = 'No "space" on C:\\disk\n\tleft; $(touch /tmp/x) `id` ü';
    expect(await report('failed', '--name', 'nas', '--problem', problem)).toBe(0);
    expect((await health()).sources[0]!.failed!.problem).toBe(
      'No "space" on C:\\disk  left; $(touch /tmp/x) `id` ü',
    );
    expect(await openKinds()).toEqual(['backup-failed:nas']);
    expect(await report('failed', '--name', 'nas', '--problem', '"\\'.repeat(400))).toBe(0);
    expect((await health()).sources[0]!.failed!.problem).toBe('"\\'.repeat(100));
    // Works again: solved.
    await new Promise((r) => setTimeout(r, 1100));
    expect(await report('ok', '--name', 'nas')).toBe(0);
    expect((await health()).sources[0]!.failed).toBeNull();
    expect(await openKinds()).toEqual([]);
  });

  it('refuses names that lead elsewhere, and anything it does not know', async () => {
    for (const name of ['../x', 'a/b', '.hidden', '', 'x'.repeat(41), 'a b', '-rf']) {
      expect(await report('ok', '--name', name), name).toBe(2);
    }
    expect(await report()).toBe(2);
    expect(await report('maybe')).toBe(2);
    expect(await report('ok', '--name')).toBe(2);
    expect(await report('ok', '--covers', 'half')).toBe(2);
    expect(await readdir(path.join(storage, 'cache'))).toEqual([]);
  });

  it('never writes through a link the app’s side put there', async () => {
    const elsewhere = path.join(checkout, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, reports);
    expect(await report('ok')).toBe(1);
    expect(await readdir(elsewhere)).toEqual([]);
    await rm(reports);

    await mkdir(reports);
    const target = path.join(checkout, 'target');
    await writeFile(target, 'mine');
    await symlink(target, path.join(reports, 'backup.ok.json'));
    expect(await report('ok')).toBe(0);
    expect(await readFile(target, 'utf8')).toBe('mine');
    expect((await health()).sources).toHaveLength(1);
  });
});

describe.skipIf(process.platform !== 'linux')('scripts/backup.sh', () => {
  it('reports a full backup', async () => {
    expect(await run('backup.sh', [], RESTIC)).toBe(0);
    expect(await health()).toMatchObject({
      covers: 'everything',
      sources: [{ name: 'restic', failed: null }],
    });
    // The database copy is private; the report can be read by the app under any user.
    const [dump] = (await readdir(path.join(storage, 'backups'))).filter((f) => /dump$/.test(f));
    expect((await stat(path.join(storage, 'backups', dump!))).mode & 0o077).toBe(0);
    expect((await stat(path.join(reports, 'restic.ok.json'))).mode & 0o044).toBe(0o044);
  });

  it('does not pass a copy of the database off as a backup of the files', async () => {
    expect(await run('backup.sh')).toBe(0);
    expect(await health()).toMatchObject({
      covers: 'database',
      sources: [{ name: 'database-copy', covers: 'database' }],
    });
  });

  it.each([
    [{ DB_FAILS: '1' }, "The database couldn't be copied"],
    [{ RESTIC_FAILS: 'backup' }, "The files couldn't all be copied"],
  ])('reports what failed: %o', async (vars, problem) => {
    expect(await run('backup.sh', [], { ...RESTIC, ...vars })).not.toBe(0);
    const h = await health();
    expect(h.lastAt).toBeNull();
    expect(h.sources).toMatchObject([{ name: 'restic', okAt: null, failed: { problem } }]);
    expect(await openKinds()).toEqual(['backup-failed:restic']);
  });

  it('counts a backup whose clean-up failed as made, and says so', async () => {
    expect(await run('backup.sh', [], { ...RESTIC, RESTIC_FAILS: 'forget' })).toBe(1);
    const h = await health();
    expect(h).toMatchObject({ covers: 'everything', overdue: false });
    const problem = "The backup was made, but old ones couldn't be cleaned up";
    expect(h.sources).toMatchObject([{ name: 'restic', failed: { problem } }]);
  });

  // Bash runs its exit trap with status 0 after these.
  it.each(['SIGPIPE', 'SIGALRM', 'SIGUSR1'] as const)(
    'never takes one that %s ended for one that worked',
    async (signal) => {
      const child = start('backup.sh', [], { ...RESTIC, DB_HANGS: '1' });
      await once(child.stderr!, 'data');
      const done = ended(child);
      process.kill(-child.pid!, signal);
      await done;
      const h = await health();
      expect(h.lastAt).toBeNull();
      expect(h.sources).toMatchObject([{ name: 'restic', okAt: null }]);
      expect(h.sources[0]!.failed).not.toBeNull();
    },
  );

  it('nor one whose output nobody reads any more', async () => {
    const child = start('backup.sh', [], RESTIC);
    child.stdout!.destroy();
    child.stderr!.resume();
    await once(child, 'exit');
    expect(child.exitCode).not.toBe(0);
    expect((await health()).lastAt).toBeNull();
    expect((await health()).sources[0]!.failed).not.toBeNull();
  });

  it('reports a backup that could not even start', async () => {
    const backups = path.join(storage, 'backups');
    await writeFile(backups, 'in the way');
    expect(await run('backup.sh', [], RESTIC)).toBe(1);
    expect((await health()).sources[0]!.failed!.problem).toBe("It couldn't start");
    await rm(backups);
    await rm(reports, { recursive: true });
    // The lock, as one run with sudo leaves it.
    await mkdir(path.join(backups, '.backup.lock'), { recursive: true });
    expect(await run('backup.sh', [], RESTIC)).toBe(1);
    expect((await health()).sources[0]!.failed!.problem).toBe("It couldn't start");
  });

  it('says nothing about a run that finds another one under way', async () => {
    const first = start('backup.sh', [], { ...RESTIC, DB_HANGS: '1' });
    await once(first.stderr!, 'data');
    expect(await run('backup.sh', [], RESTIC)).toBe(0);
    expect((await health()).sources).toEqual([]);
    const done = ended(first);
    process.kill(-first.pid!, 'SIGTERM');
    await done;
  });

  it('reports being stopped halfway, and leaves no half copy', async () => {
    const child = start('backup.sh', [], { ...RESTIC, DB_HANGS: '1' });
    await once(child.stderr!, 'data');
    const done = ended(child);
    process.kill(-child.pid!, 'SIGTERM');
    expect(await done).toBe(143);
    expect((await health()).sources[0]!.failed!.problem).toBe('It was stopped before it was done');
    const left = await readdir(path.join(storage, 'backups'));
    expect(left.filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('still works when the app cannot be told', async () => {
    await rm(path.join(storage, 'cache'), { recursive: true });
    expect(await run('backup.sh', [], RESTIC)).toBe(0);
    expect(await run('backup.sh', [], { ...RESTIC, RESTIC_FAILS: 'backup' })).toBe(1);
  });
});

describe('what the app makes of the reports', () => {
  it('says nothing is known until a backup has reported, without an alert', async () => {
    const none = { lastAt: null, covers: null, overdue: false, sources: [] };
    expect(await health()).toMatchObject(none);
    expect(await openKinds()).toEqual([]);
  });

  it('warns when the last one that worked is too long ago, as set in Settings', async () => {
    expect(DEFAULT_SETTINGS.backupWarnDays).toBe(3);
    await put('nas.ok.json', { at: ago(4 * DAY) });
    expect(await openKinds()).toEqual(['backup-overdue:']);
    expect((await admin.patch('/admin/settings', { backupWarnDays: 5 })).status).toBe(200);
    expect(await openKinds()).toEqual([]);
    expect((await health()).warnDays).toBe(5);
    for (const days of [0, 31, 1.5]) {
      expect((await admin.patch('/admin/settings', { backupWarnDays: days })).status).toBe(400);
    }
    await admin.patch('/admin/settings', { backupWarnDays: 3 });
  });

  it('does not let a fresh database copy hide that the files were not backed up', async () => {
    await put('restic.ok.json', { at: ago(4 * DAY) });
    await put('database-copy.ok.json', { covers: 'database' });
    expect(await health()).toMatchObject({ covers: 'everything', overdue: true });
    await put('restic.failed.json', { at: ago(2 * HOUR), problem: 'x' });
    expect(await openKinds()).toEqual(['backup-failed:restic', 'backup-overdue:']);
    // Another backup of everything since then does make up for it.
    await put('pc.ok.json');
    expect(await openKinds()).toEqual([]);
  });

  it('trusts nothing in that folder', async () => {
    await put('good.ok.json');
    await put('future.ok.json', { at: ago(-3 * DAY) });
    await put('format.ok.json', { format: 2 });
    await put('covers.ok.json', { covers: '<b>all</b>' });
    await put('when.ok.json', { at: 'yesterday' });
    await put('long.failed.json', { problem: 'x'.repeat(401) });
    await put('huge.ok.json', { problem: 'x'.repeat(100_000) });
    await writeFile(path.join(reports, 'broken.ok.json'), '{"format":1,');
    await writeFile(path.join(reports, 'empty.ok.json'), '');
    await writeFile(path.join(reports, 'notes.txt'), 'hello');
    await mkdir(path.join(reports, 'folder.ok.json'));
    await symlink(path.join(reports, 'good.ok.json'), path.join(reports, 'link.ok.json'));
    expect((await health()).sources.map((s) => s.name)).toEqual(['good']);

    for (let i = 0; i < 200; i++) await put(`many-${i}.ok.json`);
    expect((await readBackups(env.ctx.config.cacheDir)).length).toBeLessThanOrEqual(50);
    await rm(reports, { recursive: true });
    await writeFile(reports, 'not a folder');
    expect((await health()).sources).toEqual([]);
  });

  it('shows a run that worked in part as both', () => {
    const at = ago(HOUR);
    const r = { format: 1 as const, at, covers: 'everything' as const, problem: '1 of 21 files' };
    const h = backupHealth([{ name: 'pc', ok: { ...r, problem: '' }, failed: r }], 3);
    expect(h).toMatchObject({ lastAt: at, overdue: false });
    expect(h.sources[0]!.failed).toEqual({ at, problem: '1 of 21 files' });
  });
});
