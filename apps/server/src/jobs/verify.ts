import { createReadStream } from 'node:fs';
import { buffer } from 'node:stream/consumers';
import { type FileProblem, MiB } from '@familycloud/shared/all';
import { and, eq, gt, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import type { AppContext } from '../context';
import { type BlobRow, blobs } from '../db/schema';
import { FILE_CHECK_KEY, type FileCheckRun, reportDamage } from '../lib/health';
import { DAY_MS } from '../lib/time';
import { checksum, findMoved, isMissing, type Pace } from './maintenance';

/**
 * Reads stored files again and compares them with the checksum taken when they arrived, so that
 * damage (a dying disk, a file deleted by hand) is found while a backup still has a good copy.
 * It only ever reads: what to do about a damaged file is for people to decide.
 */

export const CHECK_EVERY_DAYS = 30;
/** A night's work, slow enough for a USB drive that others are using: about 70 GB. */
const NIGHT_MS = 2 * 3600_000;
const BYTES_PER_SECOND = 10 * MiB;
const BATCH = 50;

/** `disk`: it couldn't be read, but nor could others on the same disk. */
type Found = 'fine' | FileProblem | 'disk' | 'offline';

/** Slows reading down to `bytesPerSecond`, over all the files it is used for. */
function pacer(bytesPerSecond: number): Pace {
  let free = Date.now();
  return async function* (chunks) {
    for await (const chunk of chunks) {
      // Time spent on anything else isn't made up for by reading faster afterwards.
      free = Math.max(free, Date.now() - 1000) + (chunk.length / bytesPerSecond) * 1000;
      const ahead = free - Date.now();
      if (ahead > 50) await new Promise((r) => setTimeout(r, ahead));
      yield chunk;
    }
  };
}

/** This server's own trouble, which says nothing about the file. */
const isOurs = (err: unknown) =>
  ['EMFILE', 'ENFILE', 'ENOMEM'].includes((err as NodeJS.ErrnoException).code ?? '');

/** Reads the file where its row says it is. Changes nothing. */
async function look(ctx: AppContext, blob: BlobRow, pace?: Pace): Promise<Found> {
  const volume = { id: blob.volumeId, path: await ctx.volumes.pathOf(blob.volumeId) };
  const file = ctx.volumes.blobPath(volume.path, blob.id);
  try {
    const sha256 = await checksum(blob, file, pace);
    // With no checksum taken yet, only its size can tell.
    return sha256 && sha256 === (blob.sha256 ?? sha256) ? 'fine' : 'changed';
  } catch (err) {
    if (isOurs(err)) throw err;
    const found = (await isMissing(file))
      ? 'missing'
      : (await othersReadable(ctx, blob))
        ? 'unreadable'
        : 'disk';
    // Asked last: a disk unplugged at any point before this has no files either.
    return (await ctx.volumes.status(volume, true)).online ? found : 'offline';
  }
}

/** Enough that a disk with many bad files isn't taken for one that can't read anything. */
const SAMPLES = 10;
const SAMPLE_BYTES = 64 * 1024;

/**
 * Whether other files on the disk can be read, at least one of them. A disk that was pulled out or
 * is failing answers for a while with errors only: that's the disk, not each of the files on it.
 * With no other file to ask, it's the file.
 */
async function othersReadable(ctx: AppContext, blob: BlobRow): Promise<boolean> {
  const others = await ctx.db
    .select({ id: blobs.id, volumeId: blobs.volumeId })
    .from(blobs)
    .where(
      and(
        eq(blobs.volumeId, blob.volumeId),
        ne(blobs.id, blob.id),
        gt(blobs.size, 0),
        // Those known to be unreadable or gone would make a disk that works look bad.
        or(isNull(blobs.damage), eq(blobs.damage, 'changed')),
      ),
    )
    // Files stored or checked in the last hours come last: the server may still have them in
    // memory, and read them from there when the disk is gone.
    .orderBy(
      sql`greatest(${blobs.createdAt}, ${blobs.verifiedAt}) > now() - interval '12 hours'`,
      sql`random()`,
    )
    .limit(SAMPLES);
  let failed = false;
  for (const other of others) {
    const file = await ctx.volumes.blobFile(other);
    try {
      const start = await buffer(createReadStream(file, { end: SAMPLE_BYTES - 1 }));
      if (start.length > 0) return true;
    } catch (err) {
      if (isOurs(err)) throw err;
      if (!(await isMissing(file))) failed = true;
    }
  }
  return !failed;
}

/** Records what a check found, unless the file was moved or deleted while it was read. */
async function record(ctx: AppContext, blob: BlobRow, found: FileProblem | null): Promise<boolean> {
  const [row] = await ctx.db
    .update(blobs)
    .set({ verifiedAt: new Date(), damage: found })
    .where(and(eq(blobs.id, blob.id), eq(blobs.volumeId, blob.volumeId)))
    .returning({ id: blobs.id });
  if (!row) return false;
  if (found && found !== blob.damage) {
    ctx.log.error({ blobId: blob.id, found }, 'a stored file is damaged');
    await reportDamage(ctx, blob.id, found);
  }
  if (!found && blob.damage) {
    ctx.log.info({ blobId: blob.id }, 'a file found damaged before reads correctly again');
  }
  return true;
}

/** Checks one file. `gone`: deleted meanwhile. */
async function check(
  ctx: AppContext,
  blobId: string,
  pace?: Pace,
): Promise<{ found: Found | 'gone'; volumeId: string | null }> {
  // Moved to another disk while it was read: once more, at its new place.
  for (let tries = 0; tries < 3; tries++) {
    const [blob] = await ctx.db.select().from(blobs).where(eq(blobs.id, blobId));
    if (!blob) break;
    const { volumeId } = blob;
    const found = await look(ctx, blob, pace);
    if (found === 'offline' || found === 'disk') return { found, volumeId };
    if (found === 'missing' && (await findMoved(ctx, blob))) continue;
    if (await record(ctx, blob, found === 'fine' ? null : found)) return { found, volumeId };
  }
  return { found: 'gone', volumeId: null };
}

/** An admin's "Check again", for one file. */
export async function verifyFile(ctx: AppContext, blobId: string): Promise<void> {
  await check(ctx, blobId);
}

/**
 * The nightly check: files found damaged before, then those not read for longest, until all are
 * done or the night's time is up (the next night goes on from there).
 */
export async function verifyFiles(
  ctx: AppContext,
  opts: { forMs?: number; bytesPerSecond?: number } = {},
): Promise<{ checked: number; damaged: number }> {
  const started = Date.now();
  const forMs = opts.forMs ?? NIGHT_MS;
  const pace = pacer(opts.bytesPerSecond ?? BYTES_PER_SECOND);
  const done = { checked: 0, damaged: 0 };
  /** Disks to leave alone for tonight, and those of them that are there but can't be read. */
  const skip = new Set<string>();
  const unreadable = new Set<string>();

  /** Whether there's a result for the file. */
  const checkNext = async (id: string): Promise<boolean> => {
    const { found, volumeId } = await check(ctx, id, pace);
    if (volumeId && (found === 'offline' || found === 'disk')) {
      skip.add(volumeId);
      if (found === 'disk') unreadable.add(volumeId);
      return false;
    }
    if (found === 'gone') return false;
    done.checked++;
    if (found !== 'fine') done.damaged++;
    return true;
  };

  // With a quarter of the time at most, so that many damaged files don't keep the rest waiting.
  const damaged = await ctx.db
    .select({ id: blobs.id, volumeId: blobs.volumeId })
    .from(blobs)
    .where(isNotNull(blobs.damage))
    .orderBy(sql`${blobs.verifiedAt} ASC NULLS FIRST`);
  for (const b of damaged) {
    if (Date.now() - started >= forMs / 4) break;
    if (!skip.has(b.volumeId)) await checkNext(b.id);
  }

  const cutoff = new Date(started - CHECK_EVERY_DAYS * DAY_MS);
  const timeLeft = () => Date.now() - started < forMs;
  while (timeLeft()) {
    const due = await ctx.db
      .select({ id: blobs.id, volumeId: blobs.volumeId })
      .from(blobs)
      .where(
        and(
          isNull(blobs.damage),
          or(isNull(blobs.verifiedAt), lt(blobs.verifiedAt, cutoff)),
          skip.size ? notInArray(blobs.volumeId, [...skip]) : undefined,
        ),
      )
      .orderBy(sql`${blobs.verifiedAt} ASC NULLS FIRST`, blobs.id)
      .limit(BATCH);
    const skipped = skip.size;
    let results = 0;
    for (const b of due) {
      if (timeLeft() && !skip.has(b.volumeId) && (await checkNext(b.id))) results++;
    }
    // Nothing left, or nothing that can be checked now.
    if (results === 0 && skip.size === skipped) break;
  }

  const last: FileCheckRun = {
    at: new Date().toISOString(),
    unreadableVolumes: [...unreadable],
  };
  await ctx.settings.setRaw(FILE_CHECK_KEY, last);
  ctx.log.info({ ...done, skippedDisks: skip.size }, 'checked stored files');
  return done;
}
