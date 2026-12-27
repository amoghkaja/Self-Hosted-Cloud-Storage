import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Me } from '@familycloud/shared';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKeepPush } from '../lib/push';
import { expectAccessible, mockFetch, renderWithProviders } from '../test/utils';
import { Notifications } from './settings/Notifications';

const me = { id: 'u1', role: 'admin' } as Me;
const KEY = 'AQID'; // bytes 1, 2, 3
const OTHER = 'BAUG';

/** A browser that can do push, as far as the app uses it. */
function browser({ permission = 'default', answer = 'granted' } = {}) {
  let current: ReturnType<typeof subscription> | null = null;
  const subscription = (key: ArrayBuffer | Uint8Array) => ({
    options: { applicationServerKey: new Uint8Array(key as Uint8Array).buffer },
    toJSON: () => ({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async () => {
      current = null;
      return true;
    }),
  });
  const pushManager = {
    getSubscription: async () => current,
    subscribe: vi.fn(async (o: { applicationServerKey: Uint8Array }) => {
      current = subscription(o.applicationServerKey);
      return current;
    }),
  };
  const registration = { pushManager };
  const register = vi.fn(async () => registration);
  const notification = {
    permission,
    requestPermission: vi.fn(async () => {
      notification.permission = answer;
      return answer;
    }),
  };
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', notification);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      register,
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
    },
  });
  return {
    register,
    pushManager,
    subscribed: () => current,
    subscribe: (key: number[]) => {
      current = subscription(new Uint8Array(key));
    },
  };
}

/** The server's side: whether it knows this device. */
function server(on = false, publicKey = KEY) {
  const state = { on };
  const calls = mockFetch({
    'GET /push': () => ({ json: { publicKey, on: state.on } }),
    'PUT /push': () => {
      state.on = true;
      return { json: { ok: true } };
    },
    'DELETE /push': () => {
      state.on = false;
      return { json: { ok: true } };
    },
    'POST /push/test': () => ({ json: { ok: true } }),
  });
  return { state, made: () => calls.map((c) => `${c.method} ${c.path}`) };
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('Settings → Notifications', () => {
  it('turns them on for this device, tests them, and turns them off again', async () => {
    const b = browser();
    const s = server();
    const { container } = renderWithProviders(<Notifications me={me} />);
    // Nothing is asked of the browser before someone wants them.
    const on = await screen.findByRole('button', { name: 'Turn on for this device' });
    expect(b.register).not.toHaveBeenCalled();
    await userEvent.click(on);
    expect(await screen.findByText('On for this device')).toBeInTheDocument();
    expect(b.register).toHaveBeenCalledWith('/sw.js');
    expect(b.pushManager.subscribe.mock.calls[0]![0]).toMatchObject({ userVisibleOnly: true });
    expect([...b.pushManager.subscribe.mock.calls[0]![0].applicationServerKey]).toEqual([1, 2, 3]);
    await expectAccessible(container);

    await userEvent.click(screen.getByRole('button', { name: 'Send a test' }));
    await waitFor(() => expect(s.made()).toContain('POST /push/test'));
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(
      await screen.findByRole('button', { name: 'Turn on for this device' }),
    ).toBeInTheDocument();
    expect(s.state.on).toBe(false);
    expect(b.subscribed()).toBeNull();
  });

  it('leaves them off when the browser says no', async () => {
    browser({ answer: 'denied' });
    const s = server();
    renderWithProviders(<Notifications me={me} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }));
    await waitFor(() => expect(s.made().filter((c) => c === 'GET /push')).toHaveLength(2));
    expect(s.made()).not.toContain('PUT /push');
  });

  it('does not say on when the browser has forgotten, or has them from another key', async () => {
    const b = browser({ permission: 'granted' });
    server(true);
    const first = renderWithProviders(<Notifications me={me} />);
    expect(
      await screen.findByRole('button', { name: 'Turn on for this device' }),
    ).toBeInTheDocument();
    first.unmount();
    b.subscribe([4, 5, 6]);
    const old = b.subscribed()!;
    renderWithProviders(<Notifications me={me} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }));
    expect(await screen.findByText('On for this device')).toBeInTheDocument();
    expect(old.unsubscribe).toHaveBeenCalled();
  });

  it('says what an iPhone needs first, and when a browser can’t', async () => {
    vi.stubGlobal('isSecureContext', true);
    const agent = vi.spyOn(navigator, 'userAgent', 'get');
    agent.mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Safari/605.1');
    const first = renderWithProviders(<Notifications me={me} />);
    expect(screen.getByText(/Add to Home Screen/)).toBeInTheDocument();
    await expectAccessible(first.container);
    first.unmount();
    agent.mockReturnValue('Mozilla/5.0 (X11; Linux x86_64) Old/1.0');
    const second = renderWithProviders(<Notifications me={me} />);
    expect(screen.getByText(/can't show notifications/)).toBeInTheDocument();
    second.unmount();
    vi.stubGlobal('isSecureContext', false);
    renderWithProviders(<Notifications me={me} />);
    expect(screen.getByText(/https address/)).toBeInTheDocument();
    agent.mockRestore();
  });
});

describe('signing in again', () => {
  const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

  it('brings them back for the person who had turned them on, and nobody else', async () => {
    const b = browser({ permission: 'granted' });
    b.subscribe([1, 2, 3]);
    window.localStorage.setItem('fc:notifications-for', '"u1"');
    const s = server(false);
    for (const [id, admin] of [['u2', true] as const, ['u1', false] as const]) {
      renderHook(() => useKeepPush(id, admin));
    }
    await settle();
    expect(s.made()).toEqual([]);
    renderHook(() => useKeepPush('u1', true));
    await waitFor(() => expect(s.state.on).toBe(true));
  });

  it('leaves them off once turned off, or blocked in the browser', async () => {
    const b = browser({ permission: 'denied' });
    window.localStorage.setItem('fc:notifications-for', '"u1"');
    const s = server(false);
    renderHook(() => useKeepPush('u1', true));
    await settle();
    expect(b.register).not.toHaveBeenCalled();
    window.localStorage.setItem('fc:notifications-for', 'null');
    browser({ permission: 'granted' });
    renderHook(() => useKeepPush('u1', true));
    await settle();
    expect(s.made()).toEqual([]);
  });

  it('gives the server a new address after it got a new key', async () => {
    const b = browser({ permission: 'granted' });
    b.subscribe([1, 2, 3]);
    window.localStorage.setItem('fc:notifications-for', '"u1"');
    const s = server(false, OTHER);
    renderHook(() => useKeepPush('u1', true));
    await waitFor(() => expect(s.state.on).toBe(true));
    expect([...b.pushManager.subscribe.mock.calls[0]![0].applicationServerKey]).toEqual([4, 5, 6]);
  });
});

describe('sw.js', () => {
  const code = readFileSync(path.join(import.meta.dirname, '../../public/sw.js'), 'utf8');

  function worker(windows: { url: string; focus: () => void }[] = []) {
    const listeners: Record<string, (e: unknown) => void> = {};
    const show = vi.fn(async (_title: string, _options: Record<string, unknown>) => {});
    const openWindow = vi.fn(async (_url: string) => {});
    new Function('self', code)({
      location: { origin: 'https://cloud.example.com' },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners[type] = fn;
      },
      skipWaiting: () => {},
      registration: { showNotification: show },
      clients: { matchAll: async () => windows, openWindow },
    });
    const fire = async (type: string, event: object) => {
      let work: unknown;
      listeners[type]!({ ...event, waitUntil: (p: unknown) => (work = p) });
      await work;
    };
    const click = (url?: unknown) =>
      fire('notificationclick', { notification: { close: () => {}, data: { url } } });
    return { listeners, show, openWindow, fire, click };
  }

  it('has no part in loading pages', () => {
    expect(Object.keys(worker().listeners).sort()).toEqual([
      'install',
      'notificationclick',
      'push',
    ]);
    expect(code).not.toMatch(/caches|fetch\(/);
  });

  it('shows something for every message, even one it can’t read', async () => {
    const w = worker();
    const message = {
      title: 'Our Cloud',
      body: 'A disk is offline.',
      url: '/admin',
      tag: 'alerts',
    };
    await w.fire('push', { data: { json: () => message } });
    expect(w.show).toHaveBeenLastCalledWith(
      'Our Cloud',
      expect.objectContaining({ body: 'A disk is offline.', data: { url: '/admin' } }),
    );
    await w.fire('push', { data: null });
    expect(w.show).toHaveBeenLastCalledWith(
      'Family Cloud',
      expect.objectContaining({ body: 'The server needs a look.' }),
    );
  });

  it('opens the page it is about, and only ever one of this site', async () => {
    const w = worker();
    await w.click('/admin?tab=settings');
    expect(w.openWindow).toHaveBeenLastCalledWith('https://cloud.example.com/admin?tab=settings');
    for (const bad of [
      'https://evil.example/x',
      '//evil.example',
      'javascript:alert(1)',
      undefined,
    ]) {
      await w.click(bad);
      const opened = new URL(w.openWindow.mock.lastCall![0]);
      expect(opened.href, String(bad)).toBe('https://cloud.example.com/');
    }
  });

  it('goes to a window that has it open, and leaves the others alone', async () => {
    const admin = { url: 'https://cloud.example.com/admin', focus: vi.fn() };
    const uploading = { url: 'https://cloud.example.com/files', focus: vi.fn() };
    const w = worker([uploading, admin]);
    await w.click('/admin');
    expect(admin.focus).toHaveBeenCalled();
    expect(uploading.focus).not.toHaveBeenCalled();
    expect(w.openWindow).not.toHaveBeenCalled();
  });
});
