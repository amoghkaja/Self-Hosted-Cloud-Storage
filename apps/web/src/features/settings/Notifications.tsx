import type { Me } from '@familycloud/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import { qk } from '../../api/queries';
import { Button, QueryState, Skeleton, toast } from '../../components/ui';
import { pushStatus, pushSupport, turnOffPush, turnOnPush } from '../../lib/push';

const BLOCKED =
  "Notifications from this site are blocked. Allow them in your browser's settings for this site, then try again.";

/** Turns the messages for admins on or off, for this device only. */
export function Notifications({ me }: { me: Me }) {
  const support = pushSupport();
  if (support === 'yes') return <ThisDevice me={me} />;
  return (
    <div className="text-sm text-muted">
      {support === 'install' ? (
        <>
          <p>On an iPhone or iPad, this works once Family Cloud is on the home screen:</p>
          <ol className="mt-2 flex list-decimal flex-col gap-1 pl-5">
            <li>In Safari, tap the Share button, then “Add to Home Screen”.</li>
            <li>Open it from there, and sign in.</li>
            <li>Come back to this page, and turn notifications on.</li>
          </ol>
        </>
      ) : support === 'insecure' ? (
        <p>
          Browsers only allow this over a secure connection. Open Family Cloud at its https address.
        </p>
      ) : (
        <p>This browser can't show notifications from websites.</p>
      )}
    </div>
  );
}

function ThisDevice({ me }: { me: Me }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: qk.push, queryFn: pushStatus });
  const [busy, setBusy] = useState<'switch' | 'test' | null>(null);
  const run = async (what: 'switch' | 'test', fn: () => Promise<void>) => {
    setBusy(what);
    try {
      await fn();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
      await qc.invalidateQueries({ queryKey: qk.push });
    }
  };
  return (
    <QueryState query={q} loading={<Skeleton className="h-10" />}>
      {(s) =>
        s.on ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="flex min-w-0 flex-1 basis-60 items-center gap-2 text-sm font-medium">
              <BellRing size={18} className="shrink-0 text-success" aria-hidden />
              On for this device
            </p>
            <Button
              loading={busy === 'test'}
              onClick={() =>
                void run('test', async () => {
                  await api('/push/test', { json: {} });
                  toast.success('Sent. It should appear in a moment.');
                })
              }
            >
              Send a test
            </Button>
            <Button loading={busy === 'switch'} onClick={() => void run('switch', turnOffPush)}>
              Turn off
            </Button>
          </div>
        ) : (
          <Button
            variant="primary"
            loading={busy === 'switch'}
            onClick={() =>
              void run('switch', async () => {
                if (!(await turnOnPush(s.publicKey, me.id))) toast.error(BLOCKED);
              })
            }
          >
            Turn on for this device
          </Button>
        )
      }
    </QueryState>
  );
}
