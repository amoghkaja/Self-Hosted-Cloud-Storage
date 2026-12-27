import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ErrorCode } from '@familycloud/shared/all';
import { and, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import type { AppContext } from '../context';
import {
  auditLog,
  type BlobRow,
  blobs,
  invites,
  nodes,
  passwordResets,
  sessions,
  storageVolumes,
  uploadSessions,
  type VolumeRow,
} from '../db/schema';
import { audit } from '../lib/audit';
import { reportDamage } from '../lib/health';
import { DAY_MS } from '../lib/time';
import { purgeTrashRoots, QUOTA_LOCK } from '../modules/files/tree';
import { deleteExpiredOfficeSessions } from '../modules/office/editor';
import { releaseUpload } from '../modules/uploads/service';

const STALE_TMP_MS = 2 * DAY_MS;
export const AUDIT_RETENTION_DAYS = 365;

/** Passes a file's bytes on, no faster than it wants them read. */
export type Pace = (chunks: AsyncIterable<Buffer>) => AsyncGenerator<Buffer>;

async function sha256File(file: string, pace?: Pace): Promise<string> {
  const hash = createHash('sha256');
  const input = createReadStream(file);
  await (pace ? pipeline(input, pace, hash) : pipeline(input, hash));
  return hash.digest('hex');
}

/** A stored file's checksum, or null when it isn't as big as what was uploaded. */
export async function checksum(blob: BlobRow, file: string, pace?: Pace): Promise<string | null> {
  const sha256 = await sha256File(file, pace);
  return (await stat(file)).size === blob.size ? sha256 : null;
}

/**
 * Records a blob's checksum (used for integrity checks and verified volume moves). A damaged file
 * gets none, or its bytes would count as the right ones from then on. The hourly recovery keeps
 * asking, so it gets one once it's whole again.
 */
export async function hashBlob(ctx: AppContext, blobId: string): Promise<void> {
  const [blob] = await ctx.db.select().from(blobs).where(eq(blobs.id, blobId));
  if (!blob || blob.sha256 || blob.damage) return;
  const sha256 = await ctx.volumes.withBlobFile(blob, (file) => checksum(blob, file));
  if (sha256) {
    await ctx.db.update(blobs).set({ sha256 }).where(eq(blobs.id, blobId));
  } else {
    ctx.log.error({ blobId, found: 'changed' }, 'a stored file is damaged');
    await markChanged(ctx, blob);
  }
}

/** Permanently deletes trash older than the retention window. */
export async function purgeExpiredTrash(
  ctx: AppContext,
): Promise<{ files: number; bytes: number }> {
  const { trashRetentionDays } = await ctx.settings.get();
  const cutoff = new Date(Date.now() - trashRetentionDays * DAY_MS);
  let total = { files: 0, bytes: 0 };
  for (;;) {
    const roots = await ctx.db
      .select({ id: nodes.id })
      .from(nodes)
      .where(and(sql`${nodes.trashRootId} = ${nodes.id}`, lt(nodes.deletedAt, cutoff)))
      .limit(100);
    if (roots.length === 0) break;
    const r = await purgeTrashRoots(
      ctx,
      roots.map((x) => x.id),
    );
    total = { files: total.files + r.files, bytes: total.bytes + r.bytes };
    if (roots.length < 100) break;
  }
  if (total.files > 0) ctx.log.info(total, 'purged expired trash');
  return total;
}

/**
 * Recomputes every user's used/reserved bytes from the source of truth and fixes drift.
 * Holds the exclusive quota lock so no reservation/finalize interleaves with the recount.
 */
export async function reconcileUsage(
  ctx: AppContext,
): Promise<{ id: string; before: number; after: number }[]> {
  return ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${QUOTA_LOCK})`);
    const drift = (await tx.execute(sql`
      WITH calc AS (
        SELECT u.id, u.used_bytes, u.reserved_bytes,
          (coalesce((SELECT sum(n.size) FROM nodes n WHERE n.owner_id = u.id AND n.type = 'file'), 0)
           + coalesce((SELECT sum(v.size) FROM file_versions v JOIN nodes n ON n.id = v.node_id
                       WHERE n.owner_id = u.id), 0))::bigint AS used,
          coalesce((SELECT sum(s.size) FROM upload_sessions s
                    WHERE s.charge_user_id = u.id AND s.status IN ('uploading', 'finalizing')), 0)::bigint AS reserved
        FROM users u
      )
      UPDATE users SET used_bytes = calc.used, reserved_bytes = calc.reserved
      FROM calc
      WHERE users.id = calc.id AND (calc.used <> calc.used_bytes OR calc.reserved <> calc.reserved_bytes)
      RETURNING users.id, calc.used_bytes AS before, calc.used AS after
    `)) as unknown as { id: string; before: number; after: number }[];
    if (drift.length) ctx.log.warn({ drift }, 'corrected storage usage drift');
    return drift;
  });
}

/**
 * Releases abandoned uploads and prunes finished session rows. A session still "finalizing"
 * after its expiry was cut off by a crash: left alone it would hold its reservation forever
 * and keep a drain of its volume waiting forever.
 */
export async function expireUploads(ctx: AppContext): Promise<number> {
  const stale = await ctx.db
    .select({ id: uploadSessions.id })
    .from(uploadSessions)
    .where(
      and(
        inArray(uploadSessions.status, ['uploading', 'finalizing']),
        lt(uploadSessions.expiresAt, new Date()),
      ),
    )
    .limit(1000);
  for (const s of stale) await releaseUpload(ctx, s.id, 'expired');
  await sweepTmp(ctx);
  await ctx.db
    .delete(uploadSessions)
    .where(
      and(
        inArray(uploadSessions.status, ['completed', 'aborted', 'expired']),
        lt(uploadSessions.createdAt, new Date(Date.now() - 2 * DAY_MS)),
      ),
    );
  return stale.length;
}

/**
 * Removes temp files left behind by a crash (a WebDAV upload or a drain copy cut off mid-way).
 * Nothing live is that old: uploads expire after a day without data, and every write touches
 * the file.
 */
async function sweepTmp(ctx: AppContext): Promise<void> {
  const vols = await ctx.db
    .select()
    .from(storageVolumes)
    .where(ne(storageVolumes.status, 'retired'));
  for (const v of vols) {
    if (!(await ctx.volumes.status(v)).online) continue;
    const dir = path.join(v.path, 'tmp');
    for (const name of await readdir(dir).catch(() => [])) {
      const file = path.join(dir, name);
      const st = await stat(file).catch(() => null);
      if (st?.isFile() && Date.now() - st.mtimeMs > STALE_TMP_MS) {
        await unlink(file).catch(() => {});
      }
    }
  }
}

export async function cleanupSessions(ctx: AppContext): Promise<void> {
  const now = new Date();
  await ctx.db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, now), lt(sessions.absoluteExpiresAt, now)));
  const monthAgo = new Date(Date.now() - 30 * DAY_MS);
  await ctx.db.delete(invites).where(lt(invites.expiresAt, monthAgo));
  await ctx.db.delete(passwordResets).where(lt(passwordResets.expiresAt, monthAgo));
  await deleteExpiredOfficeSessions(ctx);
  // The security log keeps a year: long enough to look into anything, not forever.
  await ctx.db
    .delete(auditLog)
    .where(lt(auditLog.createdAt, new Date(Date.now() - AUDIT_RETENTION_DAYS * DAY_MS)));
}

/**
 * Moves every blob off a draining volume, verifying each copy by checksum before the source is
 * deleted, then retires the volume. Safe to stop and resume at any point: each blob flips
 * volumes in its own transaction, and readers holding the old file keep reading it.
 */
export async function drainVolume(ctx: AppContext, volumeId: string): Promise<void> {
  const failed = new Set<string>();
  let moved = 0;
  const setMessage = (statusMessage: string) =>
    ctx.db
      .update(storageVolumes)
      .set({ statusMessage, updatedAt: new Date() })
      .where(eq(storageVolumes.id, volumeId));

  for (;;) {
    const [vol] = await ctx.db.select().from(storageVolumes).where(eq(storageVolumes.id, volumeId));
    if (vol?.status !== 'draining') return; // cancelled or gone

    const batch = await ctx.db
      .select()
      .from(blobs)
      .where(
        and(
          eq(blobs.volumeId, volumeId),
          failed.size ? notInArray(blobs.id, [...failed]) : undefined,
        ),
      )
      .limit(20);

    if (batch.length === 0) {
      // In one statement with the checks: an upload in flight a moment ago may just have put
      // its file here.
      const retired = await ctx.db
        .update(storageVolumes)
        .set({
          status: 'retired',
          statusMessage: `Drained ${new Date().toISOString().slice(0, 10)}. Safe to unmount.`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storageVolumes.id, volumeId),
            eq(storageVolumes.status, 'draining'),
            sql`NOT EXISTS (SELECT 1 FROM ${blobs} WHERE ${blobs.volumeId} = ${volumeId})`,
            sql`NOT EXISTS (SELECT 1 FROM ${uploadSessions} WHERE ${uploadSessions.volumeId} = ${volumeId}
              AND ${uploadSessions.status} IN ('uploading', 'finalizing'))`,
          ),
        )
        .returning({ id: storageVolumes.id });
      if (retired.length > 0) {
        await audit(ctx.db, {
          actorId: null,
          action: 'volume.retired',
          targetType: 'volume',
          targetId: volumeId,
          meta: { moved },
        });
        return;
      }
      const [inflight] = await ctx.db
        .select({ n: sql<number>`count(*)::int` })
        .from(uploadSessions)
        .where(
          and(
            eq(uploadSessions.volumeId, volumeId),
            inArray(uploadSessions.status, ['uploading', 'finalizing']),
          ),
        );
      if ((inflight?.n ?? 0) > 0) {
        await setMessage(`Moved ${moved} files; waiting for ${inflight?.n} uploads to finish…`);
        await new Promise((r) => setTimeout(r, 15_000));
        continue;
      }
      if (failed.size > 0) {
        await setMessage(
          `${failed.size} files could not be moved (missing or unreadable). See the server logs.`,
        );
        return;
      }
      continue; // a file arrived (or the drain was cancelled): the next round sees it
    }

    for (const blob of batch) {
      try {
        await moveBlob(ctx, blob, vol);
        moved++;
      } catch (err) {
        const { code, status } = err as { code?: string; status?: number };
        // Nothing to move to right now: stop and let the job retry, rather than marking every
        // remaining file as unmovable.
        if (code === ErrorCode.VOLUME_OFFLINE) {
          await setMessage(`Paused after ${moved} files: this volume or the others are offline.`);
          throw err;
        }
        if (code === ErrorCode.STORAGE_FULL || status === 507) {
          await setMessage(`Paused after ${moved} files: other volumes are out of space.`);
          throw err;
        }
        failed.add(blob.id);
        ctx.log.error({ err, blobId: blob.id, volumeId }, 'failed to move blob during drain');
      }
    }
    await setMessage(`Moving files… ${moved} done`);
  }
}

/** The file itself can't be moved now, whichever disk it goes to. */
class UnreadableFile extends Error {}
/** Its bytes aren't the ones that were stored. */
class ChangedFile extends UnreadableFile {}
/** The other disk didn't take the file. */
class NotWritten extends Error {}

/** Has the disk write out a file's bytes, or a directory's names, before going on. */
async function flush(target: string): Promise<void> {
  const fh = await open(target, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** The files that are being moved, or tidied up after, right now. */
const moving = new Map<string, Promise<void>>();
/**
 * Runs `run` while no other run moves this file or tidies up after moving it. Files are only moved
 * by the one worker process, so this needs no lock in the database: that would keep a transaction
 * open for as long as a slow disk takes, and would be gone if the database restarted meanwhile.
 */
async function whileMoving(blobId: string, run: () => Promise<void>): Promise<void> {
  while (moving.has(blobId)) await moving.get(blobId);
  let done = () => {};
  moving.set(blobId, new Promise((resolve) => (done = resolve)));
  try {
    await run();
  } finally {
    moving.delete(blobId);
    done();
  }
}

const cannotRead = (cause: unknown): never => {
  throw new UnreadableFile('could not read the file', { cause });
};

/**
 * Moves one file to another disk: copies it, checks the copy, puts it in place and has all that
 * written out, then points the blob at it. Only after that does the old copy go. No row is locked
 * while a disk works: deleting a file waits for its row, and every upload for the deletion.
 */
async function moveBlob(ctx: AppContext, blob: BlobRow, from: VolumeRow): Promise<void> {
  let target: VolumeRow | undefined;
  try {
    await whileMoving(blob.id, async () => {
      if ((await ctx.volumes.currentVolume(blob.id)) !== blob.volumeId) return;
      await ctx.volumes.assertOnline(from);
      const src = ctx.volumes.blobPath(from.path, blob.id);
      if ((await isMissing(src)) && (await findMoved(ctx, blob))) return;
      const to = await ctx.volumes.pickVolume(ctx.db, blob.size, blob.volumeId);
      // Just uploaded and not checksummed yet: read it once on its own, so what is copied can be
      // checked against something.
      const firstHash = blob.sha256 ?? (await sha256File(src).catch(cannotRead));
      await ctx.volumes.assertOnline(to);
      target = to;
      const copy = await copyFile(ctx, blob, src, target);
      // Had the disk been unplugged meanwhile, all that would have gone to the empty folder it was
      // mounted on.
      await ctx.volumes.assertOnline(target);
      const placed = await stat(ctx.volumes.blobPath(target.path, blob.id)).catch(() => null);
      if (placed?.size !== copy.size) throw new NotWritten('the copy is gone');
      await recordMove(ctx, blob, from, target, { ...copy, firstHash });
    });
  } catch (err) {
    // Deleted while it was being copied: nothing went wrong.
    if ((await ctx.volumes.currentVolume(blob.id)) === blob.volumeId) {
      if (target) await removeOtherCopies(ctx, blob.id, target).catch(() => {});
      // The nightly check reads it again, and takes this back if it was a misreading.
      if (err instanceof ChangedFile) await markChanged(ctx, blob).catch(() => {});
      throw err;
    }
  }
  // Should this fail, the hourly recovery tries again.
  if (target) await removeOtherCopies(ctx, blob.id, target).catch(() => {});
}

async function markChanged(ctx: AppContext, blob: BlobRow): Promise<void> {
  const [marked] = await ctx.db
    .update(blobs)
    .set({ damage: 'changed' })
    .where(and(eq(blobs.id, blob.id), isNull(blobs.damage)))
    .returning({ id: blobs.id });
  if (marked) await reportDamage(ctx, blob.id, 'changed');
}

/** Points the blob at its checked copy on `target`, unless things have changed meanwhile. */
async function recordMove(
  ctx: AppContext,
  blob: BlobRow,
  from: VolumeRow,
  target: VolumeRow,
  copy: { size: number; sha256: string; firstHash: string },
): Promise<void> {
  const newlyDamaged = await ctx.db.transaction(async (tx) => {
    const [to] = await tx
      .select({ status: storageVolumes.status, landing: storageVolumes.landing })
      .from(storageVolumes)
      .where(eq(storageVolumes.id, target.id))
      .for('share');
    // Paused, or being emptied (even retired) since it was picked: no file may end up there any
    // more. The next round picks another disk.
    if (to?.status !== 'active' || to.landing) return false;
    const [now] = await tx
      .select({ volumeId: blobs.volumeId, sha256: blobs.sha256, damage: blobs.damage })
      .from(blobs)
      .where(eq(blobs.id, blob.id));
    if (now?.volumeId !== blob.volumeId) return false; // deleted meanwhile
    const whole = copy.size === blob.size;
    // Not that of a file cut short: a good copy put back later wouldn't match it.
    const sha256 = now.sha256 ?? (whole ? copy.firstHash : null);
    const changed = !whole || copy.sha256 !== sha256;
    if (changed) {
      // It stays: the disk may have misread it just this once. From a disk being given up it goes
      // along as it is, since nothing better will come.
      if (from.status !== 'draining') throw new ChangedFile('source checksum mismatch');
      ctx.log.error(
        { blobId: blob.id },
        'source checksum mismatch: file was corrupted on disk before the move',
      );
      await audit(tx, {
        actorId: null,
        action: 'blob.checksum_mismatch',
        targetType: 'blob',
        targetId: blob.id,
      });
    }
    await tx
      .update(blobs)
      .set({
        volumeId: target.id,
        movedFrom: blob.volumeId,
        sha256,
        damage: changed ? 'changed' : null,
      })
      .where(and(eq(blobs.id, blob.id), eq(blobs.volumeId, blob.volumeId)));
    return changed && now.damage !== 'changed';
  });
  if (newlyDamaged) await reportDamage(ctx, blob.id, 'changed');
}

/** Puts a checked copy of the file in its place on `target`, where nothing points at it yet. */
async function copyFile(ctx: AppContext, blob: BlobRow, src: string, target: VolumeRow) {
  const dst = ctx.volumes.blobPath(target.path, blob.id);
  const tmp = path.join(target.path, 'tmp', `migrate-${blob.id}-${randomUUID()}`);
  const hash = createHash('sha256');
  let size = 0;
  async function* read() {
    try {
      for await (const chunk of createReadStream(src)) {
        hash.update(chunk);
        size += chunk.length;
        yield chunk;
      }
    } catch (err) {
      cannotRead(err);
    }
  }
  try {
    await mkdir(path.dirname(tmp), { recursive: true });
    await pipeline(read, createWriteStream(tmp));
    const sha256 = hash.digest('hex');
    await flush(tmp);
    if ((await sha256File(tmp)) !== sha256) throw new Error('copy verification failed');
    await mkdir(path.dirname(dst), { recursive: true });
    await rename(tmp, dst);
    // The new name too, and those of folders just made for it, or a power cut could take it.
    for (let dir = path.dirname(dst); dir.length > target.path.length; dir = path.dirname(dir)) {
      await flush(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EINVAL') throw err; // a filesystem that has no such thing
      });
    }
    return { size, sha256 };
  } catch (err) {
    if (err instanceof UnreadableFile || (err as { code?: string }).code === 'ENOSPC') throw err;
    throw new NotWritten('could not write the copy', { cause: err });
  } finally {
    // Unless it was put in place, don't leave a (partial) copy on the target disk.
    await unlink(tmp).catch(() => {});
  }
}

/**
 * Deletes the copies a move left on other disks than the file's own: the one it came from, and
 * the one just made on `copiedTo` if the file didn't move there after all. The blob's row names
 * the first until it's gone, so a crash in between, or a disk that was just unplugged, doesn't
 * leave it taking up space for good.
 */
async function removeOtherCopies(
  ctx: AppContext,
  blobId: string,
  copiedTo?: VolumeRow,
): Promise<void> {
  await whileMoving(blobId, async () => {
    const [blob] = await ctx.db.select().from(blobs).where(eq(blobs.id, blobId));
    const volumes = await ctx.db.select().from(storageVolumes);
    const on = (id: string) => volumes.find((v) => v.id === id)!;
    const fileOn = (v: VolumeRow) => ctx.volumes.blobPath(v.path, blobId);
    if (blob) {
      // Never the last copy: this throws while the file isn't where it should be by now.
      await ctx.volumes.assertOnline(on(blob.volumeId));
      await stat(fileOn(on(blob.volumeId)));
    }
    if (copiedTo && copiedTo.id !== blob?.volumeId) await rm(fileOn(copiedTo), { force: true });
    if (!blob?.movedFrom) return;
    const old = on(blob.movedFrom);
    if (!(await ctx.volumes.status(old, true)).online) return;
    await rm(fileOn(old), { force: true });
    await ctx.db.update(blobs).set({ movedFrom: null }).where(eq(blobs.id, blobId));
  });
}

/** Whether the file isn't there, as opposed to a disk that has trouble reading it. */
export const isMissing = (file: string) =>
  stat(file).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT' || err.code === 'ENOTDIR',
  );

/**
 * Looks on the other disks for a file that isn't on the one its row names. That row comes from a
 * database backup that was restored: the file has moved since. (A blob's place only ever holds a
 * whole file, see copyFile.)
 */
export async function findMoved(ctx: AppContext, blob: BlobRow): Promise<boolean> {
  const others = await ctx.db
    .select()
    .from(storageVolumes)
    .where(ne(storageVolumes.id, blob.volumeId));
  for (const v of others) {
    const file = ctx.volumes.blobPath(v.path, blob.id);
    const st = await stat(file).catch(() => null);
    if (st?.size !== blob.size) continue;
    if (blob.sha256 && (await sha256File(file).catch(() => null)) !== blob.sha256) continue;
    await ctx.db
      .update(blobs)
      .set({ volumeId: v.id, movedFrom: null })
      .where(and(eq(blobs.id, blob.id), eq(blobs.volumeId, blob.volumeId)));
    return true;
  }
  return false;
}

/** One run of moveLanded at a time: a slow disk gets its files one by one. */
let emptying = false;
const SET_ASIDE_MS = 30 * 60_000;
/** Files that couldn't be moved off a landing disk, and when to try again (not on every upload). */
const setAside = new Map<string, number>();
/** This many files in a row that the other disk didn't take: it's the disk, not the files. */
const GIVE_UP_AFTER = 3;

/**
 * Moves the files on landing disks to the others. Whatever can't move now, because the others are
 * offline or full, stays where it is and still works; the next upload or the hourly recovery
 * tries again.
 */
export async function moveLanded(ctx: AppContext): Promise<void> {
  if (emptying) return;
  emptying = true;
  try {
    const landing = await ctx.db
      .select({ id: storageVolumes.id })
      .from(storageVolumes)
      .where(eq(storageVolumes.landing, true));
    for (const v of landing) await emptyLanding(ctx, v.id);
  } finally {
    emptying = false;
  }
}

async function emptyLanding(ctx: AppContext, volumeId: string): Promise<void> {
  let smallerThan: number | null = null;
  let notWritten = 0;
  for (;;) {
    for (const [id, until] of setAside) if (until <= Date.now()) setAside.delete(id);
    // The disk is read again with every file: the switch may be off by now, or a drain on.
    const [next] = await ctx.db
      .select({ blob: blobs, volume: storageVolumes })
      .from(blobs)
      .innerJoin(storageVolumes, eq(storageVolumes.id, blobs.volumeId))
      .where(
        and(
          eq(blobs.volumeId, volumeId),
          eq(storageVolumes.landing, true),
          inArray(storageVolumes.status, ['active', 'readonly']),
          setAside.size ? notInArray(blobs.id, [...setAside.keys()]) : undefined,
          smallerThan === null ? undefined : lt(blobs.size, smallerThan),
        ),
      )
      .limit(1);
    if (!next) return;
    try {
      await moveBlob(ctx, next.blob, next.volume);
      notWritten = 0;
    } catch (err) {
      const { code } = err as { code?: string };
      if (code === ErrorCode.VOLUME_OFFLINE) return;
      if (code === ErrorCode.STORAGE_FULL || code === 'ENOSPC') {
        smallerThan = next.blob.size; // a smaller one may still fit
      } else if (err instanceof UnreadableFile || err instanceof NotWritten) {
        // Out of the way for now, or it would hold up all the others.
        ctx.log.error({ err, blobId: next.blob.id, volumeId }, 'cannot move a file off its disk');
        setAside.set(next.blob.id, Date.now() + SET_ASIDE_MS);
        if (err instanceof NotWritten && ++notWritten === GIVE_UP_AFTER) throw err;
      } else {
        throw err;
      }
    }
  }
}

/**
 * Re-queues work that may have been lost (e.g. the worker was down when it was enqueued). Only
 * for bytes a file currently shows: an older version waits until it's restored.
 */
export async function recoverPendingWork(ctx: AppContext): Promise<void> {
  const current = sql`EXISTS (SELECT 1 FROM nodes WHERE nodes.blob_id = ${blobs.id})`;
  const pending = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(
      and(
        eq(blobs.thumbStatus, 'pending'),
        lt(blobs.createdAt, new Date(Date.now() - 10 * 60_000)),
        current,
      ),
    )
    .limit(2000);
  for (const b of pending) await ctx.jobs.send('thumbnail', { blobId: b.id });
  const videos = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(
      and(
        eq(blobs.streamStatus, 'pending'),
        lt(blobs.createdAt, new Date(Date.now() - 10 * 60_000)),
        current,
      ),
    )
    .limit(2000);
  for (const b of videos) await ctx.jobs.send('video-stream', { blobId: b.id });
  const documents = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(
      and(
        eq(blobs.previewStatus, 'pending'),
        lt(blobs.createdAt, new Date(Date.now() - 10 * 60_000)),
        current,
      ),
    )
    .limit(2000);
  for (const b of documents) await ctx.jobs.send('office-preview', { blobId: b.id });
  // Also photos stored before dates were read (a one-off backlog after updating).
  const media = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(
      and(
        eq(blobs.infoStatus, 'pending'),
        lt(blobs.createdAt, new Date(Date.now() - 10 * 60_000)),
        current,
      ),
    )
    .limit(2000);
  for (const b of media) await ctx.jobs.send('media-info', { blobId: b.id });
  const texts = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(
      and(
        eq(blobs.textStatus, 'pending'),
        lt(blobs.createdAt, new Date(Date.now() - 10 * 60_000)),
        current,
      ),
    )
    .limit(2000);
  for (const b of texts) await ctx.jobs.send('extract-text', { blobId: b.id });
  const unhashed = await ctx.db
    .select({ id: blobs.id })
    .from(blobs)
    .where(and(isNull(blobs.sha256), lt(blobs.createdAt, new Date(Date.now() - 10 * 60_000))))
    .limit(2000);
  for (const b of unhashed) await ctx.jobs.send('hash', { blobId: b.id });
  const draining = await ctx.db
    .select({ id: storageVolumes.id })
    .from(storageVolumes)
    .where(eq(storageVolumes.status, 'draining'));
  for (const v of draining) await ctx.jobs.send('drain-volume', { volumeId: v.id });
  const landing = await ctx.db
    .select({ id: storageVolumes.id })
    .from(storageVolumes)
    .where(eq(storageVolumes.landing, true));
  if (landing.length > 0) await ctx.jobs.send('move-landed', {});
  const moved = await ctx.db.select({ id: blobs.id }).from(blobs).where(isNotNull(blobs.movedFrom));
  for (const b of moved) await removeOtherCopies(ctx, b.id).catch(() => {});
}
