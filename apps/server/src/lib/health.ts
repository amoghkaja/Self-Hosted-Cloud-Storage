import type { AlertKind, FileProblem, VolumeStatus } from '@familycloud/shared/all';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { AppContext } from '../context';
import { alerts, blobs, nodes, pushSubscriptions, storageVolumes } from '../db/schema';
import { audit } from './audit';
import { backupHealth, readBackups } from './backups';
import { DAY_MS } from './time';

/** The nightly file check (jobs/verify), as it last went. Kept under this settings key. */
export const FILE_CHECK_KEY = 'fileCheck';
export interface FileCheckRun {
  at: string;
  /** Disks that are there, but on which nothing much could be read. */
  unreadableVolumes: string[];
}

export type DiskProblem = 'offline' | 'unreadable' | 'full';

/**
 * What's wrong with a disk, if anything. Once called full it stays so until there is clearly
 * room again, so a disk around the limit isn't news every time a file comes or goes.
 */
export function diskProblem(
  v: {
    status: VolumeStatus;
    online: boolean;
    disk: { totalBytes: number; freeBytes: number } | null;
  },
  was: { full?: boolean; unreadable?: boolean } = {},
): DiskProblem | null {
  if (v.status === 'retired') return null;
  if (!v.online) return 'offline';
  if (was.unreadable) return 'unreadable';
  return v.disk && v.disk.freeBytes < v.disk.totalBytes * (was.full ? 0.12 : 0.1) ? 'full' : null;
}

/** A disk that is away for a moment (a restart, a cable) is no news: only at the second look. */
const SETTLE_MS: Partial<Record<AlertKind, number>> = { 'disk-offline': 9 * 60_000 };

export interface OpenAlert {
  id: string;
  kind: AlertKind;
  subject: string;
  openedAt: Date;
  notifiedAt: Date | null;
}

export async function openAlerts(ctx: AppContext): Promise<OpenAlert[]> {
  return ctx.db
    .select({
      id: alerts.id,
      kind: alerts.kind,
      subject: alerts.subject,
      openedAt: alerts.openedAt,
      notifiedAt: alerts.notifiedAt,
    })
    .from(alerts)
    .where(isNull(alerts.resolvedAt))
    .orderBy(alerts.openedAt);
}

/** Whether a problem has lasted long enough to tell anyone. */
export const isSettled = (a: Pick<OpenAlert, 'kind' | 'openedAt'>, now = Date.now()) =>
  now - a.openedAt.getTime() >= (SETTLE_MS[a.kind] ?? 0);

export const fullDisks = (open: OpenAlert[]) =>
  new Set(open.filter((a) => a.kind === 'disk-full').map((a) => a.subject));

/** Every disk in use with what is wrong with it. */
export async function diskHealth(ctx: AppContext, open: OpenAlert[]) {
  const full = fullDisks(open);
  const run = await ctx.settings.getRaw<FileCheckRun>(FILE_CHECK_KEY);
  const unreadable = new Set(run?.unreadableVolumes ?? []);
  const rows = await ctx.db.select().from(storageVolumes).orderBy(storageVolumes.createdAt);
  return Promise.all(
    rows
      .filter((v) => v.status !== 'retired')
      .map(async (v) => {
        const { online, disk } = await ctx.volumes.status(v);
        const was = { full: full.has(v.id), unreadable: unreadable.has(v.id) };
        return {
          id: v.id,
          name: v.name,
          problem: diskProblem({ status: v.status, online, disk }, was),
          freeBytes: disk?.freeBytes ?? null,
        };
      }),
  );
}

export async function currentBackups(ctx: AppContext) {
  const { backupWarnDays } = await ctx.settings.get();
  return backupHealth(await readBackups(ctx.config.cacheDir), backupWarnDays);
}

/** Files people have now: not in the trash, and not just an older version of one. */
export const inUse = sql<boolean>`EXISTS (SELECT 1 FROM ${nodes}
  WHERE ${nodes.blobId} = ${blobs.id} AND ${nodes.deletedAt} IS NULL)`;

const KEEP_RESOLVED_MS = 90 * DAY_MS;

/** Looks for problems an admin should know about: opens an alert for each new one, and closes
 * those that are solved. */
export async function checkHealth(ctx: AppContext): Promise<void> {
  const open = await openAlerts(ctx);
  const found: { kind: AlertKind; subject: string }[] = [];
  for (const d of await diskHealth(ctx, open)) {
    if (d.problem) found.push({ kind: `disk-${d.problem}`, subject: d.id });
  }
  const damaged = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(and(isNotNull(blobs.damage), inUse));
  for (const b of damaged) found.push({ kind: 'file-damaged', subject: b.id });
  const infected = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(and(eq(blobs.scanStatus, 'infected'), inUse));
  for (const b of infected) found.push({ kind: 'virus', subject: b.id });
  const backups = await currentBackups(ctx);
  for (const s of backups.sources) {
    if (s.failed) found.push({ kind: 'backup-failed', subject: s.name });
  }
  if (backups.overdue) found.push({ kind: 'backup-overdue', subject: '' });

  const key = (a: { kind: AlertKind; subject: string }) => `${a.kind}/${a.subject}`;
  const still = new Set(found.map(key));
  const known = new Set(open.map(key));
  const fresh = found.filter((a) => !known.has(key(a)));
  for (let i = 0; i < fresh.length; i += 1000) {
    await ctx.db
      .insert(alerts)
      .values(fresh.slice(i, i + 1000))
      .onConflictDoNothing();
  }
  for (const a of open) {
    if (still.has(key(a))) continue;
    await ctx.db.update(alerts).set({ resolvedAt: new Date() }).where(eq(alerts.id, a.id));
  }
  await ctx.db
    .delete(alerts)
    .where(sql`${alerts.resolvedAt} < ${new Date(Date.now() - KEEP_RESOLVED_MS).toISOString()}`);

  // The app sends them (lib/push), if there is anything to tell and anyone to tell it to.
  const [device] = await ctx.db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .limit(1);
  if (device) await ctx.jobs.send('send-alerts', {});
}

/** For the security log, when a file is found damaged. */
export async function reportDamage(
  ctx: AppContext,
  blobId: string,
  found: FileProblem,
): Promise<void> {
  const files = await ctx.db
    .select({ id: nodes.id, name: nodes.name })
    .from(nodes)
    .where(eq(nodes.blobId, blobId));
  await audit(ctx.db, {
    actorId: null,
    action: 'file.damaged',
    targetType: files[0] ? 'node' : 'blob',
    targetId: files[0]?.id ?? blobId,
    meta: { problem: found, blobId, names: files.map((f) => f.name).slice(0, 20) },
  });
}
