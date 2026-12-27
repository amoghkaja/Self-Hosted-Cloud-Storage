import { type AlertKind, alertPage, alertText, type PushMessage } from '@familycloud/shared/all';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import type { AppContext } from '../context';
import { alerts, pushSubscriptions, sessions, users } from '../db/schema';
import { loadBranding } from '../modules/admin/branding';
import { isSettled, openAlerts } from './health';
import { DAY_MS } from './time';

// Notifications reach a phone or computer through the push service of whoever made its browser.
// They are encrypted for that one browser, and say what kind of problem there is, never a name.
// Only the app process can send them: the worker has no way out to the internet.

/**
 * The push services browsers use. The address comes from the browser, so without this list the
 * server could be made to call any other, on the family's own network for instance.
 */
export function isPushService(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  return (
    url.hostname === 'fcm.googleapis.com' ||
    ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'].some((s) =>
      url.hostname.endsWith(s),
    )
  );
}

const KEYS = 'pushKeys';
interface Keys {
  publicKey: string;
  privateKey: string;
}

/** The key pair this server signs its messages with: made once, kept encrypted. */
export async function pushKeys(ctx: AppContext): Promise<Keys> {
  const make = (): Keys => {
    const { publicKey, privateKey } = generateVAPIDKeys();
    return { publicKey, privateKey: ctx.keys.encrypt('push', privateKey) };
  };
  const open = (k: Keys): Keys => ({ ...k, privateKey: ctx.keys.decrypt('push', k.privateKey) });
  const stored =
    (await ctx.settings.getRaw<Keys>(KEYS)) ?? (await ctx.settings.initRaw(KEYS, make()));
  try {
    return open(stored);
  } catch {
    // Another SECRET_KEY than when it was made (moved to a new server without the old one).
    // Devices only take messages signed with the old key, so they have to be turned on again.
    ctx.log.warn('notifications: the signing key can’t be read any more, making a new one');
    const fresh = make();
    await ctx.settings.setRaw(KEYS, fresh);
    await ctx.db.delete(pushSubscriptions);
    return open(fresh);
  }
}

/** Devices to notify: only while signed in, by someone who is an admin right now. */
function activeDevices(ctx: AppContext, sessionId?: string) {
  const now = new Date();
  return ctx.db
    .select({
      id: pushSubscriptions.id,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
      remindedAt: pushSubscriptions.remindedAt,
      expiresAt: sessions.expiresAt,
      absoluteExpiresAt: sessions.absoluteExpiresAt,
    })
    .from(pushSubscriptions)
    .innerJoin(sessions, eq(sessions.id, pushSubscriptions.sessionId))
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(users.role, 'admin'),
        isNull(users.disabledAt),
        gt(sessions.expiresAt, now),
        gt(sessions.absoluteExpiresAt, now),
        sessionId ? eq(sessions.id, sessionId) : undefined,
      ),
    );
}
type Device = Awaited<ReturnType<typeof activeDevices>>[number];

/** Sends one message to these devices, and returns how many push services took it. */
async function deliver(
  ctx: AppContext,
  devices: Device[],
  message: Omit<PushMessage, 'title' | 'icon'>,
): Promise<number> {
  const { publicKey, privateKey } = await pushKeys(ctx);
  const { logo } = await loadBranding(ctx);
  const payload = JSON.stringify({
    ...message,
    title: ctx.config.appName,
    icon: logo ? `/api/v1/brand/icon/192?v=${encodeURIComponent(logo.version)}` : '/icon-192.png',
  } satisfies PushMessage);
  // Push services want an address to turn to. Without https browsers only allow notifications
  // on localhost, where there is none.
  const subject = ctx.config.publicUrl.startsWith('https:')
    ? ctx.config.publicOrigin
    : 'mailto:nobody@example.com';
  const taken = await Promise.all(
    devices.map(async (d) => {
      if (!isPushService(d.endpoint)) return false;
      try {
        await sendNotification(
          { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
          payload,
          {
            vapidDetails: { subject, publicKey, privateKey },
            TTL: (3 * DAY_MS) / 1000,
            urgency: 'high',
            timeout: 15_000,
          },
        );
        return true;
      } catch (err) {
        const { statusCode, message: reason } = err as { statusCode?: number; message?: string };
        if (statusCode === 404 || statusCode === 410) {
          // Turned off in the browser, or its data was cleared.
          await ctx.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, d.id));
        } else {
          // Not the error itself: it holds the device's address, which is a secret.
          const service = new URL(d.endpoint).hostname;
          ctx.log.warn({ service, statusCode, reason }, 'a notification could not be sent');
        }
        return false;
      }
    }),
  );
  return taken.filter(Boolean).length;
}

const REMIND_MS = 3 * DAY_MS;

/**
 * Tells admins about problems they haven't been told about, in one message. What no push service
 * took (no internet, say) is tried again after the next health check.
 */
export async function sendAlerts(ctx: AppContext): Promise<void> {
  const devices = await activeDevices(ctx);
  if (devices.length === 0) return;

  const open = (await openAlerts(ctx)).filter((a) => isSettled(a));
  const news = open.filter((a) => !a.notifiedAt);
  if (news.length > 0) {
    const kinds = [...new Set(news.map((a) => a.kind))];
    const count = (kind: AlertKind) => open.filter((a) => a.kind === kind).length;
    const sent = await deliver(ctx, devices, {
      body: kinds.map((k) => alertText(k, count(k))).join(' '),
      url: alertPage(kinds[0]!),
      tag: 'alerts',
    });
    for (let i = 0; sent > 0 && i < news.length; i += 1000) {
      const ids = news.slice(i, i + 1000).map((a) => a.id);
      await ctx.db.update(alerts).set({ notifiedAt: new Date() }).where(inArray(alerts.id, ids));
    }
  }

  // Notifications end with the sign-in. Someone who relies on them has no reason to open the app,
  // and would never find out.
  for (const d of devices) {
    const from = d.expiresAt.getTime() - REMIND_MS;
    if (Date.now() < from || (d.remindedAt && d.remindedAt.getTime() >= from)) continue;
    const signInAgain = d.expiresAt >= d.absoluteExpiresAt;
    const sent = await deliver(ctx, [d], {
      body: signInAgain
        ? 'This device will be signed out within 3 days, and gets no notifications after that. Sign out and in again to keep them.'
        : 'Open this once within 3 days to keep getting notifications on this device.',
      url: signInAgain ? '/settings#notifications' : '/admin',
      tag: 'sign-in',
    });
    if (sent > 0) {
      await ctx.db
        .update(pushSubscriptions)
        .set({ remindedAt: new Date() })
        .where(eq(pushSubscriptions.id, d.id));
    }
  }
}

/** A message to one device, to see whether it arrives. Null if notifications are off there. */
export async function sendTest(ctx: AppContext, sessionId: string): Promise<boolean | null> {
  const devices = await activeDevices(ctx, sessionId);
  if (devices.length === 0) return null;
  const sent = await deliver(ctx, devices, {
    body: 'Notifications work on this device.',
    url: '/settings#notifications',
    tag: 'test',
  });
  return sent > 0;
}
