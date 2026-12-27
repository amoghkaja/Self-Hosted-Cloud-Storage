import type { PushStatus } from '@familycloud/shared';
import { useEffect } from 'react';
import { api } from '../api/client';
import { readPref, writePref } from './storage';

/** `install`: iPhones and iPads only allow it for sites on the home screen. */
export type PushSupport = 'yes' | 'install' | 'insecure' | 'no';

export function pushSupport(): PushSupport {
  if (!window.isSecureContext) return 'insecure';
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) {
    return 'yes';
  }
  const ua = navigator.userAgent;
  // iPads say they are a Mac, which has no touch screen.
  const apple = /iPhone|iPad|iPod/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1);
  return apple ? 'install' : 'no';
}

const keyOf = (s: PushSubscription) => {
  const key = s.options.applicationServerKey;
  if (!key) return null;
  return btoa(String.fromCharCode(...new Uint8Array(key)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
};
const bytesOf = (key: string) =>
  Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** Who turned them on in this browser, so that they come back when that person signs in again. */
const FOR = 'notifications-for';

async function register(publicKey: string): Promise<void> {
  await navigator.serviceWorker.register('/sw.js');
  const { pushManager } = await navigator.serviceWorker.ready;
  let subscription = await pushManager.getSubscription();
  // From before the server got another key: nothing would arrive any more.
  if (subscription && keyOf(subscription) !== publicKey) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: bytesOf(publicKey),
  });
  const { endpoint, keys } = subscription.toJSON();
  await api('/push', { method: 'PUT', json: { endpoint, keys } });
}

/** Whether messages reach this browser: the server and the browser both have to know of it. */
export async function pushStatus(): Promise<PushStatus> {
  const status = await api<PushStatus>('/push');
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  return {
    ...status,
    on:
      status.on &&
      Notification.permission === 'granted' &&
      !!subscription &&
      keyOf(subscription) === status.publicKey,
  };
}

/** False if the person, or their browser, said no. Call it right from a click. */
export async function turnOnPush(publicKey: string, userId: string): Promise<boolean> {
  if ((await Notification.requestPermission()) !== 'granted') return false;
  await register(publicKey);
  writePref(FOR, userId);
  return true;
}

export async function turnOffPush(): Promise<void> {
  await api('/push', { method: 'DELETE' });
  writePref(FOR, null);
  const registration = await navigator.serviceWorker.getRegistration();
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
}

/**
 * Notifications end with the sign-in they were turned on in, and browsers now and then get a new
 * address: tells the server about this one whenever the app opens.
 */
export function useKeepPush(userId: string, admin: boolean) {
  useEffect(() => {
    if (!admin || readPref<string | null>(FOR, null) !== userId) return;
    if (pushSupport() !== 'yes' || Notification.permission !== 'granted') return;
    api<PushStatus>('/push')
      .then((s) => register(s.publicKey))
      .catch(() => {}); // Settings shows them as off, and the next visit tries again.
  }, [userId, admin]);
}
