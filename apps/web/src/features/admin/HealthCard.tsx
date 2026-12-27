import { type FileProblem, formatBytes, type HealthStatus } from '@familycloud/shared';
import { CheckCircle2, CircleDashed, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { errorMessage } from '../../api/client';
import { useAdminHealth, useCheckFileAgain } from '../../api/queries';
import { Button, QueryState, Skeleton, toast } from '../../components/ui';
import { formatRelative } from '../../lib/format';

type State = 'good' | 'bad' | 'unknown';

function Row({ state, title, children }: { state: State; title: string; children: ReactNode }) {
  const [Icon, color] =
    state === 'good'
      ? [CheckCircle2, 'text-success']
      : state === 'bad'
        ? [TriangleAlert, 'text-warning']
        : [CircleDashed, 'text-muted'];
  return (
    <li className="flex gap-3 py-3 first:pt-0 last:pb-0">
      <Icon size={18} className={`mt-0.5 shrink-0 ${color}`} aria-hidden />
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-medium">{title}</p>
        <div className="text-muted">{children}</div>
      </div>
    </li>
  );
}

const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

const PROBLEM: Record<FileProblem, string> = {
  changed: "isn't what was uploaded any more",
  unreadable: "can't be read from the disk",
  missing: "isn't on the disk any more",
};

function Files({ files }: { files: HealthStatus['files'] }) {
  const again = useCheckFileAgain();
  const { damaged, total, unchecked, lastRunAt, everyDays } = files;
  if (damaged.length > 0) {
    return (
      <Row state="bad" title={`${count(damaged.length, 'damaged file')}`}>
        <p>
          Put a good copy back from your backup, or have the owner upload the file again. The
          backups guide says how.
        </p>
        <ul className="mt-2 flex flex-col gap-3 text-text">
          {damaged.map((f) => (
            <li key={`${f.blobId}/${f.owner}/${f.name}`} className="flex flex-wrap gap-2">
              <span className="min-w-0 flex-1 basis-60 break-words">
                <span className="font-medium">{f.name}</span> ({f.owner}) {PROBLEM[f.problem]}.
                <code className="mt-0.5 block font-mono text-xs break-all text-muted">
                  {f.place}
                </code>
                {f.checkedAt && (
                  <span className="text-xs text-muted">Checked {formatRelative(f.checkedAt)}</span>
                )}
              </span>
              <Button
                size="sm"
                loading={again.isPending && again.variables === f.blobId}
                onClick={() =>
                  again.mutateAsync(f.blobId).then(
                    () => toast.success('Reading it again. This takes a moment.'),
                    (err) => toast.error(errorMessage(err)),
                  )
                }
              >
                Check again
              </Button>
            </li>
          ))}
        </ul>
      </Row>
    );
  }
  if (!lastRunAt) {
    return (
      <Row state="unknown" title="Files not checked yet">
        Every night, stored files are read again to see that they're still what was uploaded.
      </Row>
    );
  }
  return (
    <Row state="good" title="No damaged files">
      {unchecked > 0
        ? `${count(total - unchecked, 'file')} of ${total.toLocaleString()} checked so far, the rest over the next nights.`
        : `Each of the ${count(total, 'stored file')} is read again about every ${everyDays} days.`}{' '}
      Last check {formatRelative(lastRunAt)}.
    </Row>
  );
}

function Disks({ disks }: { disks: HealthStatus['disks'] }) {
  const bad = disks.filter((d) => d.problem);
  if (bad.length === 0) {
    return (
      <Row
        state="good"
        title={disks.length === 1 ? 'The disk is working' : 'All disks are working'}
      >
        {disks
          .filter((d) => d.freeBytes !== null)
          .map((d) => `${d.name}: ${formatBytes(d.freeBytes!)} free`)
          .join(', ')}
      </Row>
    );
  }
  return (
    <Row state="bad" title={`${count(bad.length, 'disk needs', 'disks need')} a look`}>
      {bad.map((d) => (
        <p key={d.id}>
          <span className="font-medium text-text">{d.name}</span>{' '}
          {d.problem === 'offline'
            ? "is offline. Files on it can't be opened until it's back."
            : d.problem === 'unreadable'
              ? "is connected, but files on it can't be read. It may be failing: check its cable, and that your backup is up to date."
              : `is almost full: ${formatBytes(d.freeBytes ?? 0)} free.`}
        </p>
      ))}
    </Row>
  );
}

/** Admin → Overview: whether the files and disks are all right. */
export function HealthCard() {
  const q = useAdminHealth();
  return (
    <section className="rounded-2xl border border-border bg-surface p-5">
      <h2 className="mb-4 text-base font-semibold">Health</h2>
      <QueryState query={q} loading={<Skeleton className="h-24" />}>
        {(h) => (
          <ul className="divide-y divide-border">
            <Files files={h.files} />
            <Disks disks={h.disks} />
          </ul>
        )}
      </QueryState>
    </section>
  );
}
