// Talks to our own app for Android (see `apps/`), which shows this page and does what a page cannot:
// keep a call going in the background, ring, and turn the screen off at the ear.

import { effect } from '@preact/signals';

type ToApp =
  /** We are signed in and can open channels. */
  | { type: 'ready' }
  | { type: 'theme'; color: string }
  | { type: 'call'; name: string; microphone: boolean; earpiece: boolean }
  | { type: 'call_ended' }
  | { type: 'subscribe'; key: string }
  | { type: 'unsubscribe' };

type FromApp =
  | { type: 'open' | 'answer'; channel: string }
  | { type: 'hang_up' }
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
}

const bridge = (window as { openCommsApp?: Bridge }).openCommsApp;

/** Whether this page is shown by our app, and not by a browser. */
export const inApp = bridge !== undefined;

const post = (message: ToApp) => bridge?.postMessage(JSON.stringify(message));

/** What the app may ask of the page. */
interface Actions {
  open(channel: string): void;
  answer(channel: string): void;
  hangUp(): void;
}

/** The call that is going on, or null. Read inside an effect. */
type CurrentCall = () => { name: string; microphone: boolean; earpiece: boolean } | null;

/** Runs once, when the page opens. */
export function prepare(actions: Actions, isReady: () => boolean, currentCall: CurrentCall) {
  if (!bridge) return;
  bridge.onmessage = ({ data }) => {
    const message: FromApp = JSON.parse(data);
    if (message.type === 'open') actions.open(message.channel);
    else if (message.type === 'answer') actions.answer(message.channel);
    else if (message.type === 'hang_up') actions.hangUp();
    else if (message.type === 'subscribed') answerSubscribe?.(message);
  };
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
