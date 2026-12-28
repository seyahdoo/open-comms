import { signal } from '@preact/signals';
import type { ClientMsg, ServerMsg } from './api';

export const connected = signal(false);

let socket: WebSocket | null = null;
let wanted = false;
let attempts = 0;
let timer: number | undefined;
let listener: (msg: ServerMsg) => void = () => {};
let isSignedIn = async () => true;

/** Opens the connection and keeps reopening it until `disconnect` is called. */
export function connect(
  onMessage: (msg: ServerMsg) => void,
  checkSignedIn: () => Promise<boolean>,
) {
  listener = onMessage;
  isSignedIn = checkSignedIn;
  wanted = true;
  open();
}

export function disconnect() {
  wanted = false;
  clearTimeout(timer);
  socket?.close();
  socket = null;
  connected.value = false;
}

/** Returns false when offline. Nothing is queued: stale voice signalling is useless. */
export function send(msg: ClientMsg): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(msg));
  return true;
}

function open() {
  clearTimeout(timer);
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`);
  socket = ws;
  ws.onmessage = (event) => {
    if (socket !== ws) return;
    const msg: ServerMsg = JSON.parse(event.data);
    if (msg.type === 'hello') {
      attempts = 0;
      connected.value = true;
    }
    listener(msg);
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    connected.value = false;
    if (wanted) timer = window.setTimeout(reopen, Math.min(500 * 2 ** attempts++, 10_000));
  };
}

/** A refused WebSocket does not say why, so ask first whether we are still signed in. */
async function reopen() {
  if ((await isSignedIn()) && wanted && !socket) open();
}

// Do not sit out the delay when the network is back or the tab is opened again.
function retryNow() {
  if (wanted && !socket) void reopen();
}
addEventListener('online', retryNow);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) retryNow();
});
