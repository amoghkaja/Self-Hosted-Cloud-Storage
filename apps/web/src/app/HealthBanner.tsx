import { alertPage, alertText } from '@familycloud/shared';
import { TriangleAlert, X } from 'lucide-react';
import { Link } from 'react-router';
import { useAdminHealth } from '../api/queries';
import { IconButton } from '../components/ui';
import { usePref } from '../lib/storage';

/**
 * For admins, on every page: what needs them (a damaged file, a disk in trouble). Dismissing it
 * hides these problems only: a new one shows again.
 */
export function HealthBanner() {
  const alerts = useAdminHealth().data?.alerts ?? [];
  const [dismissed, setDismissed] = usePref<string[]>('health-notice-dismissed', []);
  const id = (a: (typeof alerts)[number]) => `${a.kind}:${a.latestAt}`;
  const shown = alerts.filter((a) => !dismissed.includes(id(a)));
  if (shown.length === 0) return null;
  return (
    <section
      aria-label="Server problems"
      className="flex items-center gap-x-3 border-b border-warning/30 bg-warning-soft px-4 py-2 text-sm text-warning md:px-6"
    >
      <TriangleAlert size={16} aria-hidden className="shrink-0" />
      <span className="min-w-0 flex-1">
        {shown.map((a) => alertText(a.kind, a.count)).join(' ')}{' '}
        <Link to={alertPage(shown[0]!.kind)} className="font-semibold underline underline-offset-2">
          See more
        </Link>
      </span>
      <IconButton
        label="Dismiss"
        icon={<X />}
        size="sm"
        onClick={() => setDismissed(alerts.map(id))}
      />
    </section>
  );
}
