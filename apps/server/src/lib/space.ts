import type { StorageInfo, VolumeStatus } from '@familycloud/shared/all';
import { ne, sql } from 'drizzle-orm';
import type { AppContext } from '../context';
import { storageVolumes, type UserRow, users, type VolumeRow } from '../db/schema';
import { keptFree } from '../storage/volume-manager';

/**
 * How much family data a volume can hold, honouring both its "always keep free" reserve and its
 * optional capacity limit. `totalBytes` includes what is already stored there.
 */
export function volumeSpace(
  v: Pick<VolumeRow, 'capacityLimitBytes' | 'reserveBytes' | 'landing'>,
  disk: { totalBytes: number; freeBytes: number } | null,
  storedBytes: number,
): { totalBytes: number; freeBytes: number } | null {
  if (!disk) return null;
  let free = Math.max(0, disk.freeBytes - keptFree(v, disk));
  if (v.capacityLimitBytes !== null) {
    free = Math.min(free, Math.max(0, v.capacityLimitBytes - storedBytes));
  }
  return { totalBytes: storedBytes + free, freeBytes: free };
}

/**
 * The family's room across the disks that take new files (each filesystem counted once). A landing
 * disk only passes files on, so its space is no extra room, and what waits on it is about to take
 * up room on the others. Unless there are no others: then files stay on it, like on any disk.
 */
export function familySpace(
  volumes: {
    status: VolumeStatus;
    landing: boolean;
    online: boolean;
    dev: number | null;
    storedBytes: number;
    usable: { totalBytes: number; freeBytes: number } | null;
  }[],
): { totalBytes: number; freeBytes: number } {
  const open = volumes.filter((v) => v.status === 'active' && v.online);
  const others = open.filter((v) => !v.landing);
  const seen = new Set<number>();
  let totalBytes = 0;
  let freeBytes = 0;
  for (const v of others.length > 0 ? others : open) {
    if (v.dev !== null) {
      if (seen.has(v.dev)) continue;
      seen.add(v.dev);
    }
    totalBytes += v.usable?.totalBytes ?? 0;
    freeBytes += v.usable?.freeBytes ?? 0;
  }
  const waiting =
    others.length > 0 ? volumes.reduce((s, v) => s + (v.landing ? v.storedBytes : 0), 0) : 0;
  return { totalBytes, freeBytes: Math.max(0, freeBytes - waiting) };
}

/** Free space for more family files (see familySpace). */
export async function usableFreeBytes(ctx: AppContext): Promise<number> {
  const vols = await ctx.db
    .select()
    .from(storageVolumes)
    .where(ne(storageVolumes.status, 'retired'));
  const counted = vols.filter((v) => v.capacityLimitBytes !== null || v.landing).map((v) => v.id);
  const stored = counted.length ? await ctx.volumes.usage(ctx.db, counted) : new Map();
  const list = await Promise.all(
    vols.map(async (v) => {
      const { online, disk, dev } = await ctx.volumes.status(v);
      const storedBytes: number = stored.get(v.id)?.bytes ?? 0;
      return { ...v, online, dev, storedBytes, usable: volumeSpace(v, disk, storedBytes) };
    }),
  );
  return familySpace(list).freeBytes;
}

/**
 * What a person can still upload right now: the tightest of their quota, the family limit and
 * the free space on the disks. The web app, sidebar and network drive all show this number.
 */
export async function storageFor(ctx: AppContext, u: UserRow): Promise<StorageInfo> {
  const [settings, [family], disks, [versions]] = await Promise.all([
    ctx.settings.get(),
    ctx.db
      .select({
        used: sql<number>`coalesce(sum(${users.usedBytes} + ${users.reservedBytes}), 0)::bigint`,
      })
      .from(users),
    usableFreeBytes(ctx),
    ctx.db.execute(sql`
      SELECT coalesce(sum(v.size), 0)::bigint AS total
      FROM file_versions v JOIN nodes n ON n.id = v.node_id
      WHERE n.owner_id = ${u.id}
    `) as unknown as Promise<{ total: number }[]>,
  ]);
  let available = disks;
  if (u.quotaBytes !== null) {
    available = Math.min(available, u.quotaBytes - u.usedBytes - u.reservedBytes);
  }
  if (settings.globalCapacityBytes !== null) {
    available = Math.min(available, settings.globalCapacityBytes - Number(family?.used ?? 0));
  }
  return {
    usedBytes: u.usedBytes,
    versionsBytes: Math.min(u.usedBytes, Number(versions?.total ?? 0)),
    quotaBytes: u.quotaBytes,
    availableBytes: Math.max(0, available),
  };
}
