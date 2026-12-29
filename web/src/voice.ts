// Voice and screen sharing.
//
// Two connections to the server, each negotiated from one side only (see sfu.rs):
// `publisher` is offered once by us and has a fixed slot per source, `receiver` is
// offered by the server whenever there is something new to hear or see.

import { signal } from '@preact/signals';
import type { ServerMsg, Source, TrackInfo } from './api';
import { send } from './socket';
import { notify } from './store';

export type Status = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export const status = signal<Status>('idle');
export const channelId = signal<string | null>(null);
export const session = signal<number | null>(null);
export const muted = signal(false);
/** True when we joined without a microphone. */
export const listenOnly = signal(false);
export const ownScreen = signal<MediaStreamTrack | null>(null);
/** Screens of the other participants, by session. */
export const screens = signal<ReadonlyMap<number, MediaStreamTrack>>(new Map());
/** True when the browser refuses to play sound until the user clicks something. */
export const soundBlocked = signal(false);

export const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function';

const MAX_ATTEMPTS = 6;

let microphone: MediaStream | null = null;
let display: MediaStream | null = null;
let publisher: RTCPeerConnection | null = null;
let receiver: { pc: RTCPeerConnection; epoch: number } | null = null;
let slots: Record<Source, RTCRtpTransceiver> | null = null;
let attempts = 0;
/** Whether the server knows that we joined. After that, connecting again is no news to others. */
let joined = false;
let retryTimer: number | undefined;
/** Goes up on every join and leave, so slower steps notice they are outdated. */
let generation = 0;
/** Offers are handled strictly one after the other. */
let offers: Promise<void> = Promise.resolve();
const players = new Map<string, HTMLAudioElement>();

export async function join(id: string) {
  if (channelId.value === id) return;
  leave();
  const current = ++generation;
  channelId.value = id;
  status.value = 'connecting';
  muted.value = false;

  const stream = await openMicrophone();
  if (current !== generation) {
    stream?.getTracks().forEach((t) => t.stop());
    return;
  }
  microphone = stream;
  listenOnly.value = !stream;
  attempts = 0;
  joined = false;
  await negotiate();
}

export function leave() {
  if (channelId.value === null) return;
  generation++;
  send({ type: 'voice_leave' });
  closeConnections();
  for (const stream of [microphone, display]) stream?.getTracks().forEach((t) => t.stop());
  microphone = null;
  display = null;
  ownScreen.value = null;
  channelId.value = null;
  status.value = 'idle';
}

export function setMuted(value: boolean) {
  muted.value = value;
  microphone?.getAudioTracks().forEach((t) => (t.enabled = !value));
  sendState();
}

export async function startShare() {
  const current = generation;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { max: 30 } },
      // Processing meant for speech ruins music and film sound.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Offers "share system audio" where supported; other browsers ignore it.
      systemAudio: 'include',
    } as DisplayMediaStreamOptions);
  } catch (e) {
    if ((e as DOMException).name !== 'NotAllowedError') notify('Could not start screen sharing');
    return;
  }
  if (current !== generation) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  display = stream;
  const video = stream.getVideoTracks()[0]!;
  video.contentHint = 'detail'; // Prefer sharp text over smooth motion.
  video.onended = stopShare; // The browser's own "Stop sharing" button.
  ownScreen.value = video;
  await publishDisplay();
  sendState();
}

export function stopShare() {
  if (!display) return;
  display.getTracks().forEach((t) => t.stop());
  display = null;
  ownScreen.value = null;
  void publishDisplay();
  sendState();
}

/** Called from a click, which is what browsers wait for before playing sound. */
export function enableSound() {
  soundBlocked.value = false;
  players.forEach(play);
}

/** The WebSocket is up. After an outage the server has forgotten our voice session. */
export function onConnected(newSession: number) {
  session.value = newSession;
  // Without a publisher we are still asking for the microphone, and join when that is done.
  if (channelId.value && (publisher || status.value === 'reconnecting')) {
    attempts = 0;
    void negotiate();
  }
}

export function onSignal(msg: ServerMsg) {
  if (channelId.value === null) return;
  switch (msg.type) {
    case 'voice_answer': {
      const pc = publisher;
      pc?.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).then(sendState, () => retry(pc));
      break;
    }
    case 'voice_offer':
      offers = offers.then(() => acceptOffer(msg.epoch, msg.sdp, msg.tracks));
      break;
    case 'voice_error':
      retry(publisher, msg.message);
      break;
  }
}

async function openMicrophone(): Promise<MediaStream | null> {
  if (!navigator.mediaDevices) {
    notify('Browsers only allow the microphone over HTTPS or on localhost. You can listen only.');
    return null;
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    const blocked = (e as DOMException).name === 'NotAllowedError';
    notify(
      blocked
        ? 'The microphone is blocked for this site. You can listen only.'
        : 'No working microphone was found. You can listen only.',
    );
    return null;
  }
}

/** Sets up the publishing connection, for a first join and for every rejoin. */
async function negotiate() {
  const id = channelId.value;
  if (!id) return;
  closeConnections();
  const current = generation;
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  publisher = pc;
  pc.onconnectionstatechange = () => {
    if (publisher !== pc) return;
    if (pc.connectionState === 'connected') {
      status.value = 'connected';
      attempts = 0;
    } else if (pc.connectionState === 'failed') {
      retry(pc);
    }
  };

  const sendonly: RTCRtpTransceiverInit = { direction: 'sendonly' };
  const mic = microphone?.getAudioTracks()[0];
  slots = {
    mic: pc.addTransceiver(mic ?? 'audio', sendonly),
    screen: pc.addTransceiver('video', sendonly),
    screen_audio: pc.addTransceiver('audio', sendonly),
  };
  await publishDisplay();
  await pc.setLocalDescription();
  if (publisher !== pc || current !== generation) return;
  const sent = send({
    type: 'voice_join',
    channel_id: id,
    sdp: pc.localDescription!.sdp,
    mids: {
      mic: slots.mic.mid!,
      screen: slots.screen.mid!,
      screen_audio: slots.screen_audio.mid!,
    },
    muted: muted.value,
    rejoin: joined,
  });
  if (sent) joined = true;
  // When this was not sent, `onConnected` starts over once the socket is back.
}

function retry(failed: RTCPeerConnection | null, reason = 'The voice connection failed') {
  if (channelId.value === null || failed !== publisher) return;
  closeConnections();
  if (attempts >= MAX_ATTEMPTS) {
    leave();
    notify(`${reason}. Check that UDP traffic to the server is allowed, then join again.`);
    return;
  }
  status.value = 'reconnecting';
  retryTimer = window.setTimeout(negotiate, 500 * 2 ** attempts++);
}

function closeConnections() {
  clearTimeout(retryTimer);
  publisher?.close();
  publisher = null;
  slots = null;
  receiver?.pc.close();
  receiver = null;
  showTracks([]);
}

async function publishDisplay() {
  if (!slots) return;
  const { screen, screen_audio } = slots;
  await Promise.all([
    screen.sender.replaceTrack(display?.getVideoTracks()[0] ?? null),
    screen_audio.sender.replaceTrack(display?.getAudioTracks()[0] ?? null),
  ]);
}

function sendState() {
  if (channelId.value) {
    send({ type: 'voice_update', muted: muted.value, sharing: display !== null });
  }
}

async function acceptOffer(epoch: number, sdp: string, tracks: TrackInfo[]) {
  const current = generation;
  if (!publisher) return;
  if (receiver?.epoch !== epoch) {
    receiver?.pc.close();
    const fresh = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    receiver = { pc: fresh, epoch };
    fresh.onconnectionstatechange = () => {
      if (receiver?.pc === fresh && fresh.connectionState === 'failed') retry(publisher);
    };
  }
  const { pc } = receiver;
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    await pc.setLocalDescription();
  } catch {
    if (receiver?.pc === pc) retry(publisher);
    return;
  }
  if (receiver?.pc !== pc || current !== generation) return;
  send({ type: 'voice_answer', epoch, sdp: pc.localDescription!.sdp });
  showTracks(
    tracks.flatMap((info) => {
      const transceiver = pc.getTransceivers().find((t) => t.mid === info.mid);
      return transceiver ? [{ ...info, track: transceiver.receiver.track }] : [];
    }),
  );
}

/** Plays exactly the given tracks: sound here, screens through the `screens` signal. */
function showTracks(tracks: (TrackInfo & { track: MediaStreamTrack })[]) {
  const audio = tracks.filter((t) => t.source !== 'screen');
  const keep = new Set(audio.map((t) => t.track.id));
  for (const [id, player] of players) {
    if (keep.has(id)) continue;
    player.srcObject = null;
    player.remove();
    players.delete(id);
  }
  for (const { track } of audio) {
    if (players.has(track.id)) continue;
    const player = document.createElement('audio');
    player.srcObject = new MediaStream([track]);
    // Safari only plays elements that are part of the page.
    document.body.append(player);
    players.set(track.id, player);
    play(player);
  }
  screens.value = new Map(
    tracks.filter((t) => t.source === 'screen').map((t) => [t.session, t.track]),
  );
}

function play(player: HTMLAudioElement) {
  player.play().catch((e: DOMException) => {
    if (e.name === 'NotAllowedError') soundBlocked.value = true;
  });
}
