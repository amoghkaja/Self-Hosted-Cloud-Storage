import type { AdminOverview, Volume } from '@familycloud/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { expectAccessible, mockFetch, renderWithProviders } from '../test/utils';
import { AdminPage } from './admin/AdminPage';
import { DiskBreakdown } from './admin/StorageOverview';

const GB = 1024 ** 3;

const volume = (v: Partial<Volume>): Volume => ({
  id: '11111111-1111-4111-8111-111111111111',
  name: 'disk1',
  path: '/data/volumes/disk1',
  status: 'active',
  online: true,
  capacityLimitBytes: null,
  reserveBytes: 0,
  landing: false,
  usedByAppBytes: 100 * GB,
  blobCount: 400,
  disk: { totalBytes: 1000 * GB, freeBytes: 900 * GB },
  usable: { totalBytes: 1000 * GB, freeBytes: 900 * GB },
  statusMessage: null,
  createdAt: '2026-09-01T10:00:00.000Z',
  ...v,
});
const card = volume({
  id: '22222222-2222-4222-8222-222222222222',
  name: 'card',
  path: '/data/volumes/card',
  landing: true,
  usedByAppBytes: 3 * GB,
  blobCount: 12,
  disk: { totalBytes: 100 * GB, freeBytes: 60 * GB },
  usable: { totalBytes: 63 * GB, freeBytes: 60 * GB },
});

const overview = (volumes: Volume[]): AdminOverview => ({
  volumes,
  users: [],
  settings: {
    globalCapacityBytes: null,
    maxFileSizeBytes: null,
    trashRetentionDays: 30,
    versionRetentionDays: 30,
    defaultQuotaBytes: 50 * GB,
    allowedEmailDomains: [],
    virusScan: true,
    backupWarnDays: 3,
  },
  totals: {
    diskTotalBytes: 1100 * GB,
    diskFreeBytes: 960 * GB,
    reserveBytes: 0,
    usableTotalBytes: 1000 * GB,
    usableFreeBytes: 897 * GB,
    familyCapacityBytes: 1000 * GB,
    usedBytes: 103 * GB,
    reservedBytes: 0,
    allocatedQuotaBytes: 0,
    unlimitedUsers: 0,
  },
  warnings: [],
  version: 'dev',
});

const storagePage = (volumes: Volume[]) => {
  const calls = mockFetch({
    'GET /admin/overview': () => ({ json: overview(volumes) }),
    [`PATCH /admin/volumes/${card.id}`]: () => ({ json: card }),
  });
  renderWithProviders(<AdminPage />, { route: '/admin?tab=storage' });
  return calls;
};
const cardOf = async (name: string) => (await screen.findByText(name)).closest('li')!;

describe('A disk new files land on first', () => {
  it('says how much waits to move, and is switched in its limits', async () => {
    const calls = storagePage([volume({}), card]);
    const li = await cardOf('card');
    expect(li).toHaveTextContent('new files land here');
    expect(li).toHaveTextContent('Waiting to move to the other disks: 3 GB (12 files)');
    expect(await cardOf('disk1')).not.toHaveTextContent('land here');

    await userEvent.click(within(li).getByRole('button', { name: 'Limits' }));
    const dialog = await screen.findByRole('dialog');
    const toggle = within(dialog).getByRole('switch', { name: 'New files land here first' });
    expect(toggle).toBeChecked();
    expect(within(dialog).getByText(/At least 5% of the disk/)).toBeVisible();
    await expectAccessible(dialog);
    await userEvent.click(toggle);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      capacityLimitBytes: null,
      reserveBytes: 0,
      landing: false,
    });
  });

  it('with no other disk to move them to, its files are just files', async () => {
    storagePage([volume({ status: 'readonly' }), card]);
    const li = await cardOf('card');
    expect(li).toHaveTextContent('Family files 3 GB (12 files)');
    expect(li).not.toHaveTextContent('Waiting to move');
  });

  it('is shown apart from the room for family files', () => {
    render(<DiskBreakdown d={overview([volume({}), card])} />);
    expect(screen.getByText('Free for family files').closest('li')).toHaveTextContent('897 GB');
    expect(screen.getByText('Kept for new files to land on').closest('li')).toHaveTextContent(
      '63 GB',
    );
    expect(screen.queryByText(/outside the cloud’s limit/)).toBeNull();
  });
});
