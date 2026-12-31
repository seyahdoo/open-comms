// Installing the app on this device, and its notifications.

import { signal } from '@preact/signals';
import { api } from './api';
import * as native from './native';

/** Chrome and Edge offer an install dialog. Its type is not in TypeScript's library. */
interface InstallPrompt extends Event {
  prompt(): Promise<unknown>;
}

const installPrompt = signal<InstallPrompt | null>(null);

/** Only iPhones and iPads have this. There, people add the app by hand, in the Share menu. */
const homeScreen = (navigator as { standalone?: boolean }).standalone;
const addByHand = homeScreen === false && !native.inApp;

/**
 * Whether our own app shows notifications. The one for iPhones cannot: Apple only allows that with a
 * paid developer account.
 */
const appNotifies = native.onDesktop || (native.inApp && /Android/.test(navigator.userAgent));

/** Whether an install button makes sense: not when installed, or when the browser cannot. */
export const canInstall = () => installPrompt.value !== null || addByHand;

/** Shows the browser's dialog. Returns false when the person has to do it by hand. */
export function install(): boolean {
  const prompt = installPrompt.value;
  if (!prompt) return false;
  installPrompt.value = null; // It works only once. The browser sends a new one if declined.
  void prompt.prompt();
  return true;
}

/**
 * - `unsupported`: this browser cannot, or the page was not opened over HTTPS
 * - `install`: only after adding the app to the Home Screen
 */
export const notifications = signal<'unsupported' | 'install' | 'off' | 'on'>('unsupported');
/** While turning them on or off, which can take some seconds. */
export const busy = signal(false);

/** Whether this device also gets a notification when someone joins a voice channel. */
const VOICE_JOINS = 'notify-voice-joins';
export const voiceJoins = signal(localStorage.getItem(VOICE_JOINS) === 'on');

/** Whether they were turned on or off in our own app. Browsers know this themselves. */
const IN_APP = 'notify-in-app';

let worker: Promise<ServiceWorkerRegistration> | undefined;

/** Runs once, when the page opens. */
export function prepare(openChannel: (id: string) => void) {
  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt.value = event as InstallPrompt;
  });
  addEventListener('appinstalled', () => (installPrompt.value = null));

  if (native.inApp || !('serviceWorker' in navigator)) return;
  worker = navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);
  worker.catch((e) => console.warn('No service worker:', e));
  navigator.serviceWorker.addEventListener('message', (event) => openChannel(event.data.channel));
}

/**
 * Finds out whether notifications are on, after signing in. If they are, the server gets the
 * address again, because it forgets it at the end of a login and browsers can change it.
 */
export async function restore() {
  if (appNotifies) {
    const chosen = localStorage.getItem(IN_APP);
    // The app for Windows, Macs and Linux needs no permission here, and people expect them from it.
    const active = native.onDesktop ? chosen !== 'off' : chosen === 'on';
    notifications.value = active ? 'on' : 'off';
    if (active) await subscribeApp();
    return;
  }
  if (!worker) return;
  const { pushManager } = await worker;
  if (!pushManager || !('Notification' in window)) {
    notifications.value = addByHand ? 'install' : 'unsupported';
    return;
  }
  const active = Notification.permission === 'granted' && (await pushManager.getSubscription());
  if (active) await subscribe(pushManager);
  notifications.value = active ? 'on' : 'off';
}

export async function turnOn() {
  if (appNotifies) {
    await subscribeApp();
    localStorage.setItem(IN_APP, 'on');
    notifications.value = 'on';
    return;
  }
  // First, because browsers only allow the question right after a click.
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error('Notifications are blocked. Allow them for this app in the browser or system settings');
  }
  await subscribe((await worker!).pushManager);
  notifications.value = 'on';
}

export async function setVoiceJoins(on: boolean) {
  const before = voiceJoins.value;
  voiceJoins.value = on;
  try {
    if (appNotifies) await subscribeApp();
    else await subscribe((await worker!).pushManager);
  } catch (e) {
    voiceJoins.value = before;
    throw e;
  }
  localStorage.setItem(VOICE_JOINS, on ? 'on' : 'off');
}

export async function turnOff() {
  await api.unsubscribe();
  await dropSubscription();
  if (native.onDesktop) localStorage.setItem(IN_APP, 'off');
}

/** For signing out, after which the server no longer has the address either. */
export async function dropSubscription() {
  if (native.inApp && !appNotifies) return;
  if (appNotifies) {
    notifications.value = 'off';
    localStorage.removeItem(IN_APP);
    native.unsubscribe();
    return;
  }
  notifications.value = 'off';
  const subscription = await (await worker)?.pushManager?.getSubscription();
  await subscription?.unsubscribe();
}

async function subscribeApp() {
  // The server hands them to this page, which passes them on. See `Subscription` in push.rs.
  if (native.onDesktop) return api.subscribe({}, voiceJoins.value);
  const { key } = await api.pushKey();
  await api.subscribe(await native.subscribe(key), voiceJoins.value, true);
}

async function subscribe(pushManager: PushManager) {
  const { key } = await api.pushKey();
  let subscription = await pushManager.getSubscription();
  // Belongs to an earlier database, whose key is gone.
  if (subscription && encode(subscription.options.applicationServerKey) !== key) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await inTime(
    pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }),
  );
  await api.subscribe(subscription.toJSON(), voiceJoins.value);
}

/** Browsers wait forever when their push service cannot be reached. */
function inTime<T>(work: Promise<T>): Promise<T> {
  const problem = new Error("Your browser's notification service does not answer. Try again later");
  const limit = new Promise<never>((_, reject) => setTimeout(() => reject(problem), 20_000));
  return Promise.race([work, limit]);
}

function encode(key: ArrayBuffer | null): string {
  return btoa(String.fromCharCode(...new Uint8Array(key ?? [])))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}
