import type { HealthStatus } from '@familycloud/shared';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { HealthBanner } from '../app/HealthBanner';
import { expectAccessible, mockFetch, renderWithProviders } from '../test/utils';
import { HealthCard } from './admin/HealthCard';

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

function health(over: Partial<HealthStatus> = {}): HealthStatus {
  return {
    alerts: [],
    files: { total: 21, unchecked: 0, everyDays: 30, lastRunAt: hoursAgo(5), damaged: [] },
    disks: [{ id: 'd1', name: 'disk1', problem: null, freeBytes: 95 * 1024 ** 3 }],
    ...over,
  };
}
const photo = {
  blobId: 'b1',
  name: 'beach.jpg',
  owner: 'Asha',
  problem: 'changed' as const,
  place: 'disk1/blobs/ab/cd/b1',
  checkedAt: hoursAgo(5),
};
const show = (h: HealthStatus) => mockFetch({ 'GET /admin/health': () => ({ json: h }) });

beforeEach(() => window.localStorage.clear());

describe('Health in Admin → Overview', () => {
  it('says when all is well, and when files were last checked', async () => {
    show(health());
    const { container } = renderWithProviders(<HealthCard />);
    expect(await screen.findByText('No damaged files')).toBeInTheDocument();
    expect(screen.getByText(/Each of the 21 stored files is read again/)).toHaveTextContent(
      'Last check 5 hours ago.',
    );
    expect(screen.getByText('The disk is working')).toBeInTheDocument();
    await expectAccessible(container);
  });

  it('does not claim files are fine before any was checked', async () => {
    show(health({ files: { ...health().files, unchecked: 21, lastRunAt: null } }));
    renderWithProviders(<HealthCard />);
    expect(await screen.findByText('Files not checked yet')).toBeInTheDocument();
    expect(screen.queryByText('No damaged files')).not.toBeInTheDocument();
  });

  it('says how far it is while the first round takes several nights', async () => {
    show(health({ files: { ...health().files, unchecked: 6 } }));
    renderWithProviders(<HealthCard />);
    expect(await screen.findByText(/15 files of 21 checked so far/)).toBeInTheDocument();
  });

  it('lists damaged files, and has one read again', async () => {
    const calls = mockFetch({
      'GET /admin/health': () => ({
        json: health({ files: { ...health().files, damaged: [photo] } }),
      }),
      'POST /admin/health/files/b1/check': () => ({ json: { ok: true } }),
    });
    const { container } = renderWithProviders(<HealthCard />);
    expect(await screen.findByText('1 damaged file')).toBeInTheDocument();
    expect(screen.getByText('beach.jpg').parentElement).toHaveTextContent(
      "beach.jpg (Asha) isn't what was uploaded any more.",
    );
    expect(screen.getByText('disk1/blobs/ab/cd/b1')).toBeInTheDocument();
    await expectAccessible(container);
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/admin/health/files/b1/check')).toBe(true),
    );
  });

  it('says what is wrong with a disk', async () => {
    const disk = health().disks[0]!;
    show(
      health({
        disks: [
          disk,
          { ...disk, id: 'd2', name: 'usb', problem: 'offline', freeBytes: null },
          { ...disk, id: 'd3', name: 'card', problem: 'full', freeBytes: 1024 ** 3 },
        ],
      }),
    );
    renderWithProviders(<HealthCard />);
    expect(await screen.findByText('2 disks need a look')).toBeInTheDocument();
    expect(screen.getByText('usb').parentElement).toHaveTextContent('usb is offline.');
    expect(screen.getByText('card').parentElement).toHaveTextContent('almost full: 1 GB free');
    expect(screen.queryByText('disk1')).not.toBeInTheDocument();
  });
});

describe('the note about problems on every page', () => {
  const region = () => screen.queryByRole('region', { name: 'Server problems' });

  it('stays away while there are none', async () => {
    const calls = show(health());
    renderWithProviders(<HealthBanner />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(region()).not.toBeInTheDocument();
  });

  it('can be dismissed, and comes back for a new problem', async () => {
    const damaged = { kind: 'file-damaged' as const, count: 1, latestAt: hoursAgo(5) };
    show(health({ alerts: [damaged] }));
    const first = renderWithProviders(<HealthBanner />);
    expect(await screen.findByRole('region', { name: 'Server problems' })).toHaveTextContent(
      'A stored file is damaged. See more',
    );
    await expectAccessible(first.container);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(region()).not.toBeInTheDocument();
    first.unmount();

    show(
      health({
        alerts: [damaged, { kind: 'virus', count: 2, latestAt: hoursAgo(0) }],
      }),
    );
    const second = renderWithProviders(<HealthBanner />);
    expect(await screen.findByRole('region', { name: 'Server problems' })).toHaveTextContent(
      'Viruses were found in 2 files. See more',
    );
    expect(screen.getByRole('link', { name: 'See more' })).toHaveAttribute(
      'href',
      '/admin?tab=settings',
    );
    second.unmount();

    show(health({ alerts: [{ ...damaged, count: 3, latestAt: hoursAgo(1) }] }));
    renderWithProviders(<HealthBanner />);
    expect(await screen.findByRole('region', { name: 'Server problems' })).toHaveTextContent(
      '3 stored files are damaged.',
    );
  });
});
