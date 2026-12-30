// Talks to our own apps for Android, Windows, Macs and Linux (see `apps/`), which show this page and do what a page
// cannot: keep a call going in the background, ring, turn the screen off at the ear, or notice a key
// that is pressed in another window.

import { effect } from '@preact/signals';

type ToApp =
  /** We are signed in and can open channels. */
  | { type: 'ready' }
  | { type: 'theme'; color: string }
  | { type: 'call'; name: string; microphone: boolean; earpiece: boolean }
  | { type: 'call_ended' }
  | { type: 'subscribe'; key: string }
  | { type: 'unsubscribe' }
  | ToDesktop;

/** Only the app for Windows, Macs and Linux knows these. */
type ToDesktop =
  | { type: 'notify'; title: string; body: string; channel: string; tag: string }
  /** Everyone who is calling us right now. */
  | { type: 'ringing'; calls: { channel: string; name: string }[] }
  /** How many messages are meant for us. */
  | { type: 'pings'; count: number }
  /** The key for push to talk, as in `KeyboardEvent.code`, while it is of use. */
  | { type: 'watch_key'; code: string | null };

type FromApp =
  | { type: 'open' | 'answer' | 'decline'; channel: string }
  | { type: 'hang_up' }
  /** The key for push to talk, while another window is in front. */
  | { type: 'key'; down: boolean }
  | Subscribed;

/** The answer to `subscribe`. */
interface Subscribed {
  type: 'subscribed';
  subscription?: PushSubscriptionJSON;
  problem?: string;
}

/** The app puts this into the page before anything else runs, only on our own address. */
interface Bridge {
  postMessage(text: string): void;
  onmessage: ((event: { data: string }) => void) | null;
  /** Only in the app for Windows, Macs and Linux, in place of `onmessage`. */
  listen?(receive: (text: string) => void): void;
}

const bridge = (window as { openCommsApp?: Bridge }).openCommsApp;

/** Whether this page is shown by our app, and not by a browser. */
export const inApp = bridge !== undefined;
/** Whether that is the one for Windows, Macs and Linux. */
export const onDesktop = bridge?.listen !== undefined;

const post = (message: ToApp) => bridge?.postMessage(JSON.stringify(message));

/** What the app may ask of the page. */
interface Actions {
  open(channel: string): void;
  answer(channel: string): void;
  decline(channel: string): void;
  hangUp(): void;
  talk(on: boolean): void;
}

/** The call that is going on, or null. Read inside an effect. */
type CurrentCall = () => { name: string; microphone: boolean; earpiece: boolean } | null;

/** Runs once, when the page opens. */
export function prepare(actions: Actions, isReady: () => boolean, currentCall: CurrentCall) {
  if (!bridge) return;
  const receive = (text: string) => {
    const message: FromApp = JSON.parse(text);
    if (message.type === 'open') actions.open(message.channel);
    else if (message.type === 'answer') actions.answer(message.channel);
    else if (message.type === 'decline') actions.decline(message.channel);
    else if (message.type === 'hang_up') actions.hangUp();
    else if (message.type === 'key') actions.talk(message.down);
    else if (message.type === 'subscribed') answerSubscribe?.(message);
  };
  if (bridge.listen) bridge.listen(receive);
  else bridge.onmessage = ({ data }) => receive(data);
  effect(() => {
    if (isReady()) post({ type: 'ready' });
  });
  let before = '';
  effect(() => {
    const call = currentCall();
    const message: ToApp = call ? { type: 'call', ...call } : { type: 'call_ended' };
    const now = JSON.stringify(message);
    if (now !== before) post(message);
    before = now;
  });
}

/** Does nothing except in the app for Windows, Macs and Linux. */
export const tellDesktop = (message: ToDesktop) => {
  if (onDesktop) post(message);
};

/** The bars of the phone around the page get this colour. */
export const showColor = (color: string) => post({ type: 'theme', color });

let answerSubscribe: ((message: Subscribed) => void) | undefined;

/** Asks for the permission if needed. Returns where to send notifications to this device. */
export async function subscribe(key: string): Promise<PushSubscriptionJSON> {
  const answer = await new Promise<Subscribed>((resolve) => {
    answerSubscribe = resolve;
    post({ type: 'subscribe', key });
  });
  if (!answer.subscription) throw new Error(answer.problem);
  return answer.subscription;
}

export const unsubscribe = () => post({ type: 'unsubscribe' });
