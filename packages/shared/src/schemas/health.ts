import { z } from 'zod';
import { Bytes, Id, IsoDate } from './common';

/** What an admin is told about. Each is about one file, one disk or one kind of backup. */
export const AlertKind = z.enum([
  'file-damaged',
  'virus',
  'disk-offline',
  'disk-unreadable',
  'disk-full',
  'backup-failed',
  'backup-overdue',
]);
export type AlertKind = z.infer<typeof AlertKind>;

/**
 * What reading a stored file again found: other bytes than were uploaded (`changed`), a disk that
 * can't read it (`unreadable`), or no file (`missing`).
 */
export const FileProblem = z.enum(['changed', 'unreadable', 'missing']);
export type FileProblem = z.infer<typeof FileProblem>;

/** What backups last said about themselves (scripts/backup-report.sh). */
export const BackupHealth = z.object({
  /** The last one that worked, and whether it had the files too or only the database. */
  lastAt: IsoDate.nullable(),
  covers: z.enum(['everything', 'database']).nullable(),
  /** It's longer ago than `warnDays` (Settings.backupWarnDays). */
  overdue: z.boolean(),
  warnDays: z.number().int(),
  sources: z.array(
    z.object({
      name: z.string(),
      covers: z.enum(['everything', 'database']),
      okAt: IsoDate.nullable(),
      /** Its last run, if that failed and no other backup has made up for it since. */
      failed: z.object({ at: IsoDate, problem: z.string().nullable() }).nullable(),
    }),
  ),
});
export type BackupHealth = z.infer<typeof BackupHealth>;

/** Admin → Overview → Health. */
export const HealthStatus = z.object({
  /** Problems open now, one line per kind. */
  alerts: z.array(z.object({ kind: AlertKind, count: z.number().int(), latestAt: IsoDate })),
  files: z.object({
    /** Stored files, older versions and the trash included. */
    total: z.number().int(),
    /** Not read again yet since they were stored. */
    unchecked: z.number().int(),
    /** Each file is read again about this often. */
    everyDays: z.number().int(),
    lastRunAt: IsoDate.nullable(),
    /** Files people have now that aren't what was uploaded (the first 100). */
    /** Of files people have; `damaged` lists the first hundred, by name and owner. */
    damagedCount: z.number().int(),
    damaged: z.array(
      z.object({
        blobId: Id,
        name: z.string(),
        owner: z.string(),
        problem: FileProblem,
        /** Below the storage folder's volumes/, for putting a good copy back. */
        place: z.string(),
        checkedAt: IsoDate.nullable(),
      }),
    ),
  }),
  backups: BackupHealth,
  disks: z.array(
    z.object({
      id: Id,
      name: z.string(),
      problem: z.enum(['offline', 'unreadable', 'full']).nullable(),
      freeBytes: Bytes.nullable(),
    }),
  ),
});
export type HealthStatus = z.infer<typeof HealthStatus>;
