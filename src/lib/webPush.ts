import type { User } from 'firebase/auth';
import { deleteDoc, doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { deleteToken, getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { app, db, ensureUserProfile } from './firebase';

const DEVICE_ID_STORAGE_KEY = 'fizain_push_device_id';
const PUSH_TOKEN_STORAGE_KEY = 'fizain_push_fcm_token';
const PUSH_DISABLED_PREFIX = 'fizain_push_disabled_';

let cachedPushToken: string | null = null;
const recentNotifyTimestamps = new Map<string, number>();

export interface ScanPushPayload {
  title: string;
  body: string;
  scanId?: string;
  eventType?: 'saved' | 'updated' | 'printed';
  pickupCode?: string;
}

export function isWebPushSupported(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      'Notification' in window &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window
    );
  } catch {
    return false;
  }
}

export function getCachedPushToken(): string | null {
  if (cachedPushToken) return cachedPushToken;
  try {
    return localStorage.getItem(PUSH_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function setCachedPushToken(token: string | null): void {
  cachedPushToken = token;
  try {
    if (token) {
      localStorage.setItem(PUSH_TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(PUSH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures
  }
}

export function isPushOptedOutForUser(uid: string): boolean {
  try {
    return localStorage.getItem(`${PUSH_DISABLED_PREFIX}${uid}`) === '1';
  } catch {
    return false;
  }
}

function setPushOptOutForUser(uid: string, optedOut: boolean): void {
  try {
    if (optedOut) {
      localStorage.setItem(`${PUSH_DISABLED_PREFIX}${uid}`, '1');
    } else {
      localStorage.removeItem(`${PUSH_DISABLED_PREFIX}${uid}`);
    }
  } catch {
    // Ignore storage failures
  }
}

function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
      return existing;
    }
    const randomPart =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const nextId = `web_${randomPart}`.slice(0, 128);
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, nextId);
    return nextId;
  } catch {
    return `web_${Date.now().toString(36)}`;
  }
}

function buildDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Web Browser';
  const ua = navigator.userAgent || '';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/i.test(ua)
          ? 'Mac'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Device';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua) && !/Edg\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua) && !/Chrome\//i.test(ua)
          ? 'Safari'
          : 'Browser';
  return `${browser} on ${os}`.slice(0, 80);
}

async function savePushTokenToFirestore(user: User, fcmToken: string): Promise<void> {
  await ensureUserProfile(user, { defaultColorMode: 'bw', darkMode: false });
  const deviceId = getOrCreateDeviceId();
  const ref = doc(db, `users/${user.uid}/pushTokens`, deviceId);
  const existing = await getDoc(ref);
  const deviceLabel = buildDeviceLabel();
  const userAgent = (typeof navigator !== 'undefined' ? navigator.userAgent : '').slice(0, 220);

  if (existing.exists()) {
    await updateDoc(ref, {
      token: fcmToken.slice(0, 512),
      deviceLabel,
      userAgent,
      enabled: true,
      updatedAt: serverTimestamp(),
    });
  } else {
    await setDoc(ref, {
      id: deviceId,
      ownerId: user.uid,
      token: fcmToken.slice(0, 512),
      platform: 'web',
      deviceLabel,
      userAgent,
      enabled: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
}

async function obtainAndStoreFcmToken(user: User): Promise<string> {
  const messagingSupported = await isSupported();
  if (!messagingSupported) {
    throw new Error('This browser does not support Firebase Web Push messaging.');
  }

  const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
  await navigator.serviceWorker.ready;

  const vapidKeyRaw = (import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined)?.trim();
  const messaging = getMessaging(app);
  const fcmToken = await getToken(messaging, {
    serviceWorkerRegistration: registration,
    ...(vapidKeyRaw ? { vapidKey: vapidKeyRaw } : {}),
  });

  if (!fcmToken || fcmToken.length < 20) {
    throw new Error('Could not obtain a Web Push token. Check browser notification permission.');
  }

  await savePushTokenToFirestore(user, fcmToken);
  setCachedPushToken(fcmToken);
  return fcmToken;
}

export async function enableDevicePushNotifications(user: User): Promise<string> {
  if (!isWebPushSupported()) {
    throw new Error('Web Push notifications are not supported in this browser.');
  }
  const permission =
    Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notification permission was blocked in browser settings.');
  }
  setPushOptOutForUser(user.uid, false);
  return obtainAndStoreFcmToken(user);
}

export async function syncExistingPushRegistration(user: User): Promise<boolean> {
  if (!isWebPushSupported()) return false;
  if (Notification.permission !== 'granted') return false;
  if (isPushOptedOutForUser(user.uid)) return false;
  try {
    await obtainAndStoreFcmToken(user);
    return true;
  } catch {
    return false;
  }
}

export async function disableDevicePushNotifications(user: User): Promise<void> {
  setPushOptOutForUser(user.uid, true);
  setCachedPushToken(null);
  const deviceId = getOrCreateDeviceId();
  await deleteDoc(doc(db, `users/${user.uid}/pushTokens`, deviceId)).catch(() => {});
  try {
    if (await isSupported()) {
      const messaging = getMessaging(app);
      await deleteToken(messaging).catch(() => {});
    }
  } catch {
    // Ignore deleteToken errors when no active push subscription exists
  }
}

export async function fetchPushServerConfigured(): Promise<boolean> {
  try {
    const res = await fetch('/api/push/status');
    if (!res.ok) return false;
    const data = (await res.json()) as { configured?: boolean };
    return Boolean(data.configured);
  } catch {
    return false;
  }
}

export function subscribeForegroundPush(
  onReceive: (payload: { title: string; body: string; pickupCode?: string }) => void
): () => void {
  let active = true;
  let unsubscribeFn: (() => void) | null = null;

  void isSupported()
    .then((supported) => {
      if (!supported || !active) return;
      const messaging = getMessaging(app);
      unsubscribeFn = onMessage(messaging, (msg) => {
        const title = msg.notification?.title || msg.data?.title || 'Fizain Scan';
        const body = msg.notification?.body || msg.data?.body || 'Scan updated across devices.';
        const pickupCode = msg.data?.pickupCode;
        onReceive({ title, body, pickupCode });
      });
    })
    .catch(() => {});

  return () => {
    active = false;
    if (unsubscribeFn) {
      unsubscribeFn();
    }
  };
}

export async function notifyScanDevices(
  user: User | null,
  payload: ScanPushPayload
): Promise<void> {
  if (!user || typeof navigator === 'undefined' || !navigator.onLine) return;

  const dedupeKey = `${user.uid}:${payload.scanId || ''}:${payload.eventType || 'saved'}:${payload.title}`;
  const now = Date.now();
  const prevTs = recentNotifyTimestamps.get(dedupeKey) ?? 0;
  // Throttle repeated identical auto-save push alerts within 20s
  if (payload.eventType !== 'printed' && now - prevTs < 20_000) {
    return;
  }
  recentNotifyTimestamps.set(dedupeKey, now);

  try {
    const idToken = await user.getIdToken();
    const excludeToken = getCachedPushToken();
    await fetch('/api/push/notify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        ...payload,
        ...(excludeToken ? { excludeToken } : {}),
      }),
    });
  } catch {
    // Non-blocking notification dispatch
  }
}
