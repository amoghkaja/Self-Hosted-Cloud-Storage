import path from 'node:path';
import { HealthStatus, IdParams, Ok } from '@familycloud/shared/all';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { blobs, nodes, storageVolumes, users } from '../../db/schema';
import { CHECK_EVERY_DAYS } from '../../jobs/verify';
import { notFound } from '../../lib/errors';
import {
  currentBackups,
  diskHealth,
  FILE_CHECK_KEY,
  type FileCheckRun,
  inUse,
  isSettled,
  openAlerts,
} from '../../lib/health';
import { toIso, toIsoOrNull } from '../../lib/time';
import { requireAdmin } from '../../plugins/auth';

/** Admin → Overview → Health: what the worker's checks found (jobs/verify, lib/health). */
export const healthRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const { db } = ctx;

  app.addHook('preHandler', async (req) => {
    requireAdmin(req);
  });

  app.get('/admin/health', { schema: { response: { 200: HealthStatus } } }, async () => {
    const open = await openAlerts(ctx);
    const kinds = new Map<string, HealthStatus['alerts'][number]>();
    for (const a of open) {
      if (!isSettled(a)) continue;
      const count = (kinds.get(a.kind)?.count ?? 0) + 1;
      kinds.set(a.kind, { kind: a.kind, count, latestAt: toIso(a.openedAt) }); // oldest first
    }
    const [totals] = await db
      .select({
        total: sql<number>`count(*)::int`,
        unchecked: sql<number>`(count(*) FILTER (WHERE ${blobs.verifiedAt} IS NULL))::int`,
        damaged: sql<number>`(count(*) FILTER (WHERE ${blobs.damage} IS NOT NULL AND ${inUse}))::int`,
      })
      .from(blobs);
    const damaged = await db
      .selectDistinct({
        id: blobs.id,
        damage: blobs.damage,
        verifiedAt: blobs.verifiedAt,
        name: nodes.name,
        owner: users.displayName,
        disk: storageVolumes.path,
      })
      .from(blobs)
      .innerJoin(nodes, eq(nodes.blobId, blobs.id))
      .innerJoin(users, eq(users.id, nodes.ownerId))
      .innerJoin(storageVolumes, eq(storageVolumes.id, blobs.volumeId))
      .where(and(isNotNull(blobs.damage), isNull(nodes.deletedAt)))
      .orderBy(desc(blobs.verifiedAt), nodes.name)
      .limit(100);
    return {
      alerts: [...kinds.values()],
      files: {
        total: totals?.total ?? 0,
        unchecked: totals?.unchecked ?? 0,
        everyDays: CHECK_EVERY_DAYS,
        lastRunAt: (await ctx.settings.getRaw<FileCheckRun>(FILE_CHECK_KEY))?.at ?? null,
        damagedCount: totals?.damaged ?? 0,
        damaged: damaged.map((d) => ({
          blobId: d.id,
          name: d.name,
          owner: d.owner,
          problem: d.damage!,
          place: path.relative(ctx.config.volumesRoot, ctx.volumes.blobPath(d.disk, d.id)),
          checkedAt: toIsoOrNull(d.verifiedAt),
        })),
      },
      backups: await currentBackups(ctx),
      disks: await diskHealth(ctx, open),
    };
  });

  // After a good copy was put back, or to see whether the disk only misread it.
  app.post(
    '/admin/health/files/:id/check',
    { schema: { params: IdParams, response: { 200: Ok } } },
    async (req) => {
      const [blob] = await db
        .select({ id: blobs.id })
        .from(blobs)
        .where(and(eq(blobs.id, req.params.id), isNotNull(blobs.damage)));
      if (!blob) throw notFound('Damaged file');
      await ctx.jobs.send('verify-file', { blobId: blob.id });
      return { ok: true as const };
    },
  );
};
