import type { HealthStatus, PushMessage } from '@familycloud/shared/all';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as webPush from 'web-push';
import { buildApp } from '../src/app';
import { createLogger } from '../src/context';
import { alerts, blobs, pushSubscriptions, sessions, settings, users } from '../src/db/schema';
import { Keyring } from '../src/lib/crypto';
import { checkHealth } from '../src/lib/health';
import { isPushService, pushKeys, sendAlerts } from '../src/lib/push';
import {
  ADMIN_PASSWORD,
  addMember,
  bytes,
  Client,
  createTestEnv,
  setupAdmin,
  type TestEnv,
  uploadFile,
} from './helpers';

// Nothing leaves this machine: what would be sent is looked at here.
vi.mock('web-push', async (original) => ({
  ...(await original<typeof webPush>()),
  sendNotification: vi.fn(),
}));
const send = vi.mocked(webPush.sendNotification);

const DAY = 24 * 3600_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

let env: TestEnv;
let admin: Client;
let adminId: string;
let member: Client;
let root: string;

/** As a browser hands it out. */
const device = (name: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
  keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
});
const turnOn = (who: Client, json: object) => who.req('PUT', '/push', { json: json as never });
/** The same admin, on another device. */
async function signIn(app = env.app) {
  const client = new Client(app);
  const login = { email: 'admin@example.com', password: ADMIN_PASSWORD };
  expect((await client.post('/auth/login', login)).status).toBe(200);
  return client;
}
const sent = () =>
  send.mock.calls.map(([to, payload]) => ({
    to: to.endpoint.split('/').at(-1),
    ...(JSON.parse(payload as string) as PushMessage),
  }));
const failWith = (statusCode?: number) =>
  Object.assign(new Error('no'), { statusCode, endpoint: 'https://fcm.googleapis.com/secret' });
const problem = (kind: 'virus' | 'file-damaged' | 'disk-offline', subject: string) =>
  env.ctx.db.insert(alerts).values({ kind, subject });

beforeAll(async () => {
  env = await createTestEnv();
  const a = await setupAdmin(env);
  admin = a.client;
  adminId = a.me.id;
  root = a.me.rootNodeId;
  member = (await addMember(env, admin, 'kid@example.com')).client;
});
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  await env.ctx.db.delete(alerts);
  await env.ctx.db.delete(pushSubscriptions);
  await env.ctx.db.update(sessions).set({ expiresAt: inDays(30), absoluteExpiresAt: inDays(90) });
  env.jobs.sent.length = 0;
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
});

describe('turning notifications on', () => {
  it('only accepts the push services of browsers, so the server calls no other address', async () => {
    for (const ok of [
      'https://fcm.googleapis.com/fcm/send/x',
      'https://updates.push.services.mozilla.com/wpush/v2/x',
      'https://web.push.apple.com/x',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ]) {
      expect(isPushService(ok), ok).toBe(true);
    }
    for (const bad of [
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/x',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilpush.apple.com/x',
      'https://fcm.googleapis.com@127.0.0.1/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://127.0.0.1/x',
      'https://192.168.0.1/x',
      'https://db:5432/x',
      'https://[::1]/x',
      'https://push.apple.com/x',
      'file:///etc/passwd',
      'nonsense',
    ]) {
      expect(isPushService(bad), bad).toBe(false);
      expect((await turnOn(admin, { ...device('x'), endpoint: bad })).status, bad).toBe(400);
    }
    const odd = { ...device('x'), endpoint: `https://fcm.googleapis.com/${'ü'.repeat(500)}` };
    expect((await turnOn(admin, odd)).status).toBe(400);
    // Nor one that got into the database some other way.
    await turnOn(admin, device('x'));
    await env.ctx.db.update(pushSubscriptions).set({ endpoint: 'https://192.168.0.1/x' });
    expect((await admin.post('/push/test', {})).status).toBe(502);
    expect(send).not.toHaveBeenCalled();
  });

  it('is for admins only', async () => {
    expect((await member.get('/push')).status).toBe(403);
    expect((await turnOn(member, device('kid'))).status).toBe(403);
    expect((await member.del('/push')).status).toBe(403);
    expect((await member.post('/push/test', {})).status).toBe(403);
  });

  it('turns them on and off for this device, and sends a test', async () => {
    expect((await admin.get('/push')).body.on).toBe(false);
    expect((await admin.post('/push/test', {})).status).toBe(409);
    const both = await Promise.all([1, 2].map(() => turnOn(admin, device('pc'))));
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await admin.get('/push')).body.on).toBe(true);
    expect((await admin.post('/push/test', {})).status).toBe(200);
    expect(sent()).toMatchObject([{ to: 'pc', body: 'Notifications work on this device.' }]);
    send.mockRejectedValue(failWith(500));
    const failed = await admin.post('/push/test', {});
    expect(failed).toMatchObject({ status: 502, body: { code: 'PUSH_FAILED' } });
    expect((await admin.del('/push')).status).toBe(200);
    expect((await admin.get('/push')).body.on).toBe(false);
  });

  it('copes with many tabs, and two sign-ins, asking at the same moment', async () => {
    const other = await signIn();
    for (let round = 0; round < 25; round++) {
      await env.ctx.db.delete(pushSubscriptions);
      const all = await Promise.all(
        [admin, other, admin, other, admin].map((who) => turnOn(who, device('same'))),
      );
      expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(await env.ctx.db.select().from(pushSubscriptions)).toHaveLength(1);
    }
  });

  it('never writes the address to the log, whatever goes wrong', async () => {
    const lines: string[] = [];
    const config = { ...env.ctx.config, logLevel: 'debug' as const };
    const log = createLogger(config, { write: (line) => void lines.push(line) });
    const app = await buildApp({ ...env.ctx, log });
    try {
      // Signed out in the very moment it is turned on.
      for (let round = 0; round < 15; round++) {
        const other = await signIn(app);
        const [on] = await Promise.all([turnOn(other, device('hush')), other.post('/auth/logout')]);
        expect([200, 401]).toContain(on.status);
      }
      expect(await env.ctx.db.select().from(pushSubscriptions)).toHaveLength(0);

      const other = await signIn(app);
      await env.ctx.db.execute(sql`alter table push_subscriptions rename to away`);
      const broken = await turnOn(other, device('hush'));
      await env.ctx.db.execute(sql`alter table away rename to push_subscriptions`);
      expect(broken.status).toBe(500);
      const logged = lines.join('');
      expect(logged).toContain('42P01'); // the reason is there
      expect(logged).not.toMatch(/hush|B{87}|a{22}/);
    } finally {
      await app.close();
    }
  });

  it('goes along when someone else signs in to the same browser', async () => {
    await turnOn(admin, device('pc'));
    const other = await signIn();
    await turnOn(other, device('pc'));
    expect(await env.ctx.db.select().from(pushSubscriptions)).toHaveLength(1);
    expect((await admin.get('/push')).body.on).toBe(false);
  });

  it('keeps the signing key encrypted, and makes a new one if that can’t be read', async () => {
    const keys = await pushKeys(env.ctx);
    expect(await pushKeys(env.ctx)).toEqual(keys);
    const [row] = await env.ctx.db.select().from(settings).where(eq(settings.key, 'pushKeys'));
    expect(JSON.stringify(row)).not.toContain(keys.privateKey);
    expect(JSON.stringify((await admin.get('/push')).body)).not.toContain(keys.privateKey);

    await turnOn(admin, device('pc'));
    const moved = { ...env.ctx, keys: new Keyring('another-secret-key-than-before-0123456789') };
    const fresh = await pushKeys(moved);
    expect(fresh.publicKey).not.toBe(keys.publicKey);
    expect(await pushKeys(moved)).toEqual(fresh);
    // Made for the old key: these browsers would never show anything again.
    expect(await env.ctx.db.select().from(pushSubscriptions)).toEqual([]);
    await env.ctx.settings.setRaw('pushKeys', null);
  });
});

describe('telling admins about problems', () => {
  it('sends one message per problem, without any names, and again if it comes back', async () => {
    await turnOn(admin, device('phone'));
    const up = await uploadFile(admin, root, 'secret plans.pdf', bytes(2_000, 1));
    expect(up.final!.status).toBe(200);
    await env.ctx.db.update(blobs).set({ damage: 'changed' });
    await checkHealth(env.ctx);
    expect(env.jobs.take('send-alerts')).toHaveLength(1);
    await sendAlerts(env.ctx);
    await checkHealth(env.ctx);
    await sendAlerts(env.ctx);
    expect(sent()).toEqual([
      {
        to: 'phone',
        title: env.ctx.config.appName,
        body: 'A stored file is damaged.',
        url: '/admin',
        icon: '/icon-192.png',
        tag: 'alerts',
      },
    ]);
    // Still in the note on every page, until it is solved.
    expect(((await admin.get('/admin/health')).body as HealthStatus).alerts).toHaveLength(1);

    await env.ctx.db.update(blobs).set({ damage: null });
    await checkHealth(env.ctx);
    await sendAlerts(env.ctx);
    expect(send).toHaveBeenCalledTimes(1);
    await env.ctx.db.update(blobs).set({ damage: 'missing' });
    await checkHealth(env.ctx);
    await sendAlerts(env.ctx);
    expect(send).toHaveBeenCalledTimes(2);
    await env.ctx.db.update(blobs).set({ damage: null });
  });

  it('puts everything new in one message, and counts all there is of it', async () => {
    await turnOn(admin, device('phone'));
    await problem('file-damaged', 'a');
    await sendAlerts(env.ctx);
    await problem('file-damaged', 'b');
    await problem('virus', 'c');
    await sendAlerts(env.ctx);
    expect(sent().map((m) => m.body)).toEqual([
      'A stored file is damaged.',
      '2 stored files are damaged. A virus was found in a file.',
    ]);
  });

  it('waits with an offline disk until it has been away for a while', async () => {
    await turnOn(admin, device('phone'));
    await problem('disk-offline', 'd');
    await sendAlerts(env.ctx);
    expect(send).not.toHaveBeenCalled();
    await env.ctx.db.update(alerts).set({ openedAt: new Date(Date.now() - 10 * 60_000) });
    await sendAlerts(env.ctx);
    expect(sent().map((m) => m.body)).toEqual(['A disk is offline.']);
  });

  it('tries again later when no push service could be reached', async () => {
    await turnOn(admin, device('phone'));
    await problem('virus', 'a');
    const warn = vi.spyOn(env.ctx.log, 'warn');
    send.mockRejectedValue(failWith());
    await sendAlerts(env.ctx);
    // The device's address is a secret: whoever has it can send to it.
    expect(JSON.stringify(warn.mock.calls)).toContain('fcm.googleapis.com');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/phone|secret/);
    warn.mockRestore();
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    await sendAlerts(env.ctx);
    await sendAlerts(env.ctx);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps the news for when someone turns notifications on', async () => {
    await problem('virus', 'a');
    await checkHealth(env.ctx).then(() => problem('virus', 'b'));
    expect(env.jobs.take('send-alerts')).toEqual([]);
    await sendAlerts(env.ctx);
    await turnOn(admin, device('phone'));
    await sendAlerts(env.ctx);
    expect(sent()).toHaveLength(1);
  });

  it('forgets a device whose browser turned them off, and still tells the others', async () => {
    const phone = await signIn();
    await turnOn(admin, device('pc'));
    await turnOn(phone, device('phone'));
    send.mockImplementation(async (to) => {
      if (to.endpoint.endsWith('pc')) throw failWith(410);
      return { statusCode: 201, body: '', headers: {} };
    });
    await problem('virus', 'a');
    await sendAlerts(env.ctx);
    expect((await admin.get('/push')).body.on).toBe(false);
    expect((await phone.get('/push')).body.on).toBe(true);
    await problem('virus', 'b');
    send.mockClear();
    await sendAlerts(env.ctx);
    expect(sent().map((m) => m.to)).toEqual(['phone']);
  });
});

describe('who gets them', () => {
  const news = async () => {
    send.mockClear();
    await problem('virus', Math.random().toString());
    await sendAlerts(env.ctx);
    return send.mock.calls.length;
  };

  it('ends when the device is signed out, here or from another one', async () => {
    const phone = await signIn();
    await turnOn(phone, device('phone'));
    expect(await news()).toBe(1);
    await phone.post('/auth/logout', {});
    expect(await news()).toBe(0);
    expect(await env.ctx.db.select().from(pushSubscriptions)).toEqual([]);

    const lost = await signIn();
    await turnOn(lost, device('lost'));
    const list = (await lost.get('/auth/sessions')).body.items as {
      id: string;
      current: boolean;
    }[];
    await admin.del(`/auth/sessions/${list.find((s) => s.current)!.id}`);
    expect(await news()).toBe(0);
  });

  it('is never someone whose sign-in ran out, who was disabled or is no admin any more', async () => {
    await turnOn(admin, device('pc'));
    expect(await news()).toBe(1);
    const { db } = env.ctx;
    for (const over of [{ expiresAt: inDays(-1) }, { absoluteExpiresAt: inDays(-1) }]) {
      await db.update(sessions).set(over);
      expect(await news()).toBe(0);
      await db.update(sessions).set({ expiresAt: inDays(30), absoluteExpiresAt: inDays(90) });
    }
    for (const over of [{ role: 'member' as const }, { disabledAt: new Date() }]) {
      await db.update(users).set(over).where(eq(users.id, adminId));
      expect(await news()).toBe(0);
      await db.update(users).set({ role: 'admin', disabledAt: null }).where(eq(users.id, adminId));
    }
    expect(await news()).toBe(1);
  });

  it('says so once, some days before a sign-in ends and the messages with it', async () => {
    await turnOn(admin, device('pc'));
    await env.ctx.db.update(sessions).set({ expiresAt: inDays(4) });
    await sendAlerts(env.ctx);
    expect(send).not.toHaveBeenCalled();
    await env.ctx.db.update(sessions).set({ expiresAt: inDays(2) });
    await sendAlerts(env.ctx);
    // Every visit tells the server the browser's address again.
    await turnOn(admin, device('pc'));
    await turnOn(admin, device('pc-new-address'));
    await sendAlerts(env.ctx);
    expect(sent().map((m) => m.body)).toEqual([
      'Open this once within 3 days to keep getting notifications on this device.',
    ]);
    // Opened since then, and now at the end of the 90 days a sign-in lasts at most.
    await env.ctx.db.update(pushSubscriptions).set({ remindedAt: inDays(-29) });
    const end = inDays(2);
    await env.ctx.db.update(sessions).set({ expiresAt: end, absoluteExpiresAt: end });
    await sendAlerts(env.ctx);
    expect(sent().at(-1)!.body).toMatch(/^This device will be signed out within 3 days/);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
