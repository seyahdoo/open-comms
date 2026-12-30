// Messages and calls, as notifications of the system.

import { Notification } from 'electron';
import { LINUX } from './system.js';

export interface Message {
  title: string;
  body: string;
  channel: string;
  /** A notification replaces an earlier one with the same tag. */
  tag: string;
}

export interface Call {
  channel: string;
  name: string;
}

/** Kept until they are gone, because they no longer react to clicks after that. */
const messages = new Map<string, Notification>();
const calls = new Map<string, Notification>();

export function showMessage({ title, body, tag }: Message, onClick: () => void) {
  messages.get(tag)?.close();
  const notification = new Notification({ id: tag, title, body });
  notification.on('click', onClick);
  notification.show();
  messages.set(tag, notification);
}

/** For when the app is on screen, which shows the same. */
export function clearMessages() {
  messages.forEach((n) => n.close());
  messages.clear();
}

interface CallActions {
  open(channel: string): void;
  answer(channel: string): void;
  decline(channel: string): void;
}

/** Shows who is calling, for as long as they do. With `inFront`, the page is enough for new ones. */
export function showCalls(ringing: Call[], inFront: boolean, actions: CallActions) {
  for (const [channel, notification] of calls) {
    if (ringing.some((c) => c.channel === channel)) continue;
    notification.close();
    calls.delete(channel);
  }
  if (inFront) return;
  for (const { channel, name } of ringing) {
    if (calls.has(channel)) continue;
    const notification = new Notification({
      id: `ring${channel}`,
      title: `${name} is calling`,
      actions: [
        { type: 'button', text: 'Answer' },
        { type: 'button', text: 'Decline' },
      ],
      timeoutType: 'never',
      ...(LINUX && { urgency: 'critical' as const }), // Some desktops would still hide it after a while.
      silent: true, // The page rings.
    });
    notification.on('click', () => actions.open(channel));
    notification.on('action', ({ actionIndex }) => {
      if (actionIndex === 0) actions.answer(channel);
      else actions.decline(channel);
    });
    notification.show();
    calls.set(channel, notification);
  }
}

export function clearAll() {
  clearMessages();
  calls.forEach((n) => n.close());
  calls.clear();
}
