import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { type BackupHealth, IsoDate } from '@familycloud/shared/all';
import { z } from 'zod';
import { isFolder, readSmall } from './shared-folder';
import { DAY_MS } from './time';

// Backups are made outside the app, which only hears how they went: scripts/backup-report.sh
// leaves <name>.ok.json and <name>.failed.json in cache/backup, each about the last such run.

const Report = z.object({
  format: z.literal(1),
  at: IsoDate,
  covers: z.enum(['everything', 'database']),
  problem: z.string().max(400),
});
type Report = z.infer<typeof Report>;

export interface BackupSource {
  name: string;
  ok: Report | null;
  failed: Report | null;
}

const FILE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,39})\.(ok|failed)\.json$/;
/** More than anyone has; the folder could hold anything. */
const MAX_FILES = 50;

export async function readBackups(cacheDir: string, now = Date.now()): Promise<BackupSource[]> {
  const dir = path.join(cacheDir, 'backup');
  if (!(await isFolder(dir))) return [];
  const names = (await readdir(dir).catch(() => [])).filter((f) => FILE.test(f)).sort();
  const sources = new Map<string, BackupSource>();
  for (const file of names.slice(0, MAX_FILES)) {
    const [, name, result] = FILE.exec(file) as unknown as [string, string, 'ok' | 'failed'];
    const report = parse(await readSmall(path.join(dir, file), 4096));
    // One from the future (a clock that was wrong) would look recent for ever.
    if (!report || Date.parse(report.at) > now + DAY_MS) continue;
    const source = sources.get(name) ?? { name, ok: null, failed: null };
    source[result] = report;
    sources.set(name, source);
  }
  return [...sources.values()];
}

function parse(text: string | null): Report | null {
  if (text === null) return null;
  try {
    return Report.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

const time = (r: Report | null) => (r ? Date.parse(r.at) : 0);
const newest = (list: (Report | null)[]) =>
  list.reduce<Report | null>((a, b) => (time(b) > time(a) ? b : a), null);

/** How the backups are doing, taken together. */
export function backupHealth(
  sources: BackupSource[],
  warnDays: number,
  now = Date.now(),
): BackupHealth {
  const successes = sources.map((s) => s.ok);
  const full = newest(successes.filter((r) => r?.covers === 'everything'));
  // A copy of the database alone doesn't stand in for the files, once those were backed up too.
  const last = full ?? newest(successes);
  const madeUpFor = (failed: Report) =>
    successes.some(
      (r) => time(r) > time(failed) && (r!.covers === 'everything' || failed.covers === 'database'),
    );
  return {
    lastAt: last?.at ?? null,
    covers: last?.covers ?? null,
    overdue: last !== null && now - time(last) > warnDays * DAY_MS,
    warnDays,
    sources: sources
      .map((s) => ({
        name: s.name,
        covers: newest([s.ok, s.failed])!.covers,
        okAt: s.ok?.at ?? null,
        // Only while it's the last word on it.
        failed:
          s.failed && time(s.failed) >= time(s.ok) && !madeUpFor(s.failed)
            ? { at: s.failed.at, problem: s.failed.problem || null }
            : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
