import { ErrorCode, Ok, PushStatus, PushSubscriptionBody } from '@familycloud/shared/all';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pushSubscriptions, sessions } from '../../db/schema';
import { AppError, badRequest, conflict, findPgError, unauthenticated } from '../../lib/errors';
import { isPushService, pushKeys, sendTest } from '../../lib/push';
import { requireAdmin } from '../../plugins/auth';
import { strictLimit } from '../../plugins/security';

/** Settings → Notifications, for the device that asks: each sign-in has its own. */
export const pushRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const { db } = ctx;

  app.addHook('preHandler', async (req) => {
    requireAdmin(req);
  });

  app.get('/push', { schema: { response: { 200: PushStatus } } }, async (req) => {
    const { sessionId } = requireAdmin(req);
    const { publicKey } = await pushKeys(ctx);
    const [row] = await db
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.sessionId, sessionId));
    return { publicKey, on: row !== undefined };
  });

  app.put(
    '/push',
    { config: strictLimit(30), schema: { body: PushSubscriptionBody, response: { 200: Ok } } },
    async (req) => {
      const { sessionId } = requireAdmin(req);
      const { endpoint, keys } = req.body;
      if (!isPushService(endpoint)) {
        throw badRequest("This browser's notifications go through a service that isn't supported.");
      }
      const stored = db.transaction(async (tx) => {
        // One at a time: several tabs opening at once would trip over each other's row.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('push'))`);
        const [session] = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .for('key share');
        if (!session) throw unauthenticated(); // signed out this very moment
        // A browser has one address, whoever is signed in: it goes along to the new sign-in.
        await tx
          .delete(pushSubscriptions)
          .where(
            and(
              eq(pushSubscriptions.endpoint, endpoint),
              ne(pushSubscriptions.sessionId, sessionId),
            ),
          );
        // Browsers do this at every visit: what this sign-in was reminded of stays as it is.
        await tx
          .insert(pushSubscriptions)
          .values({ sessionId, endpoint, ...keys })
          .onConflictDoUpdate({ target: pushSubscriptions.sessionId, set: { endpoint, ...keys } });
      });
      await stored.catch((err) => {
        if (err instanceof AppError) throw err;
        // The database's own error quotes the address and the keys, which don't belong in the log.
        throw new Error(
          `A push address could not be stored (${findPgError(err)?.code ?? 'no answer'})`,
        );
      });
      return { ok: true as const };
    },
  );

  app.delete('/push', { schema: { response: { 200: Ok } } }, async (req) => {
    const { sessionId } = requireAdmin(req);
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.sessionId, sessionId));
    return { ok: true as const };
  });

  app.post(
    '/push/test',
    { config: strictLimit(10), schema: { response: { 200: Ok } } },
    async (req) => {
      const sent = await sendTest(ctx, requireAdmin(req).sessionId);
      if (sent === null) throw conflict('Notifications are off on this device.');
      if (!sent) {
        throw new AppError(
          502,
          ErrorCode.PUSH_FAILED,
          "The browser's push service didn't take the message. Turn notifications off and on again, and check that the server has internet access.",
        );
      }
      return { ok: true as const };
    },
  );
};
