// Voice, video and screen sharing.
//
// Two connections to the server, each negotiated from one side only (see sfu.rs):
// `publisher` is offered once by us and has a fixed slot per source, `receiver` is
// offered by the server whenever there is something new to hear or see.

import { signal } from '@preact/signals';
import type { ServerMsg, Source, TrackInfo } from './api';
import { send } from './socket';
import * as sound from './sound';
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
export const ownCamera = signal<MediaStreamTrack | null>(null);
/** The same for cameras. */
export const cameras = signal<ReadonlyMap<number, MediaStreamTrack>>(new Map());
/** Phones have a camera on each side. */
export const canTurnCamera = signal(false);
/** Whether our own picture is shown like in a mirror, as people expect of a front camera. */
export const mirrored = signal(true);

export const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function';

const MAX_ATTEMPTS = 6;

let microphone: MediaStream | null = null;
let display: MediaStream | null = null;
let facing: 'user' | 'environment' = 'user';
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
  void updateOutputs();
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
  ownCamera.value?.stop();
  ownCamera.value = null;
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

/** Small enough for a call with many people, since each of them receives all of the others. */
const CAMERA = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { max: 24 } };
const CAMERA_BITRATE = 700_000;

/** While it is starting, which can take a moment. */
export const cameraBusy = signal(false);

export async function startCamera() {
  if (cameraBusy.value) return;
  const current = generation;
  let track: MediaStreamTrack;
  cameraBusy.value = true;
  try {
    const video = { ...CAMERA, facingMode: facing };
    const stream = await navigator.mediaDevices.getUserMedia({ video });
    track = stream.getVideoTracks()[0]!;
  } catch (e) {
    const { name } = e as DOMException;
    if (name === 'NotAllowedError') notify('The camera is blocked for this site');
    else if (name === 'NotFoundError') notify('No camera was found');
    else notify('The camera could not be started. Maybe another app is using it.');
    stopCamera(); // The one before, when changing to another.
    return;
  } finally {
    cameraBusy.value = false;
  }
  if (current !== generation) return track.stop();
  track.contentHint = 'motion';
  track.onended = stopCamera; // It was unplugged, or the permission was taken back.
  mirrored.value = track.getSettings().facingMode !== 'environment';
  ownCamera.value = track;
  const devices = await navigator.mediaDevices.enumerateDevices();
  canTurnCamera.value =
    matchMedia('(pointer: coarse)').matches && devices.filter((d) => d.kind === 'videoinput').length > 1;
  await publishCamera();
  sendState();
}

export function stopCamera() {
  if (!ownCamera.value) return;
  ownCamera.value.stop();
  ownCamera.value = null;
  void publishCamera();
  sendState();
}

/** Changes between the front and the back of a phone, which cannot use both at once. */
export async function turnCamera() {
  if (cameraBusy.value) return;
  facing = facing === 'user' ? 'environment' : 'user';
  ownCamera.value?.stop();
  await startCamera();
}

navigator.mediaDevices?.addEventListener('devicechange', updateOutputs);

/** Keeps the choice of outputs up to date, as headsets come and go. */
async function updateOutputs() {
  if (!microphone) return;
  await sound.findOutputs();
  const chosen = sound.output.value;
  if (chosen === sound.AUTOMATIC || sound.outputs.value.some((o) => o.id === chosen)) return;
  await setOutput(sound.AUTOMATIC);
}

/** Changes where the call is heard. Has to be called directly from a click. */
export async function setOutput(id: string) {
  try {
    if (sound.byMicrophone) await switchMicrophone(id);
    else await sound.sendTo(id);
  } catch (e) {
    console.warn('Could not change the sound output:', e);
    notify('This phone did not allow changing the sound output');
  }
}

/** On Android, the microphone decides where the sound comes out. See sound.ts. */
async function switchMicrophone(id: string) {
  const current = generation;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { ...PROCESSING, deviceId: id === sound.AUTOMATIC ? 'default' : { exact: id } },
  });
  if (current !== generation) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const track = stream.getAudioTracks()[0]!;
  track.enabled = !muted.value;
  const old = microphone;
  microphone = stream;
  sound.output.value = id;
  // A connection that is being set up right now takes the new one by itself.
  await slots?.mic.sender.replaceTrack(track);
  old?.getTracks().forEach((t) => t.stop());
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

const PROCESSING = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

async function openMicrophone(): Promise<MediaStream | null> {
  if (!navigator.mediaDevices) {
    notify('Browsers only allow the microphone over HTTPS or on localhost. You can listen only.');
    return null;
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        ...PROCESSING,
        // The choice from the call before. Without it the browser takes its default.
        deviceId: sound.byMicrophone && sound.output.value ? sound.output.value : undefined,
      },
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
    camera: pc.addTransceiver('video', {
      ...sendonly,
      sendEncodings: [{ maxBitrate: CAMERA_BITRATE }],
    }),
  };
  await Promise.all([publishDisplay(), publishCamera()]);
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
      camera: slots.camera.mid!,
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

async function publishCamera() {
  await slots?.camera.sender.replaceTrack(ownCamera.value);
}

function sendState() {
  if (channelId.value) {
    send({
      type: 'voice_update',
      muted: muted.value,
      sharing: display !== null,
      camera: ownCamera.value !== null,
    });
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

/** Plays exactly the given tracks: sound in sound.ts, pictures through the signals. */
function showTracks(tracks: (TrackInfo & { track: MediaStreamTrack })[]) {
  const from = (source: Source) =>
    new Map(tracks.filter((t) => t.source === source).map((t) => [t.session, t.track]));
  sound.playTracks(
    tracks.filter((t) => t.source === 'mic' || t.source === 'screen_audio').map((t) => t.track),
  );
  screens.value = from('screen');
  cameras.value = from('camera');
}
