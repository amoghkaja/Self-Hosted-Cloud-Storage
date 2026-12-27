import { z } from 'zod';

/** Notifications for admins, as this device's sign-in has them. */
export const PushStatus = z.object({
  /** This server's key: browsers only take messages signed with the one they were given. */
  publicKey: z.string(),
  on: z.boolean(),
});
export type PushStatus = z.infer<typeof PushStatus>;

/** What the browser hands out when notifications are turned on (PushSubscription.toJSON()). */
export const PushSubscriptionBody = z.object({
  endpoint: z
    .url()
    .max(1000)
    .regex(/^[\x21-\x7e]+$/),
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}=?$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}(==)?$/),
  }),
});
export type PushSubscriptionBody = z.infer<typeof PushSubscriptionBody>;

/** One notification, as apps/web/public/sw.js shows it. */
export interface PushMessage {
  title: string;
  body: string;
  /** The page it opens, on this site. */
  url: string;
  icon: string;
  /** A newer one with the same tag takes its place on the screen. */
  tag: string;
}
