// Voice, video and screen sharing.
//
// Two connections to the server, each negotiated from one side only (see sfu.rs):
// `publisher` is offered once by us and has a fixed slot per source, `receiver` is
// offered by the server whenever there is something new to hear or see.

import { computed, effect, signal } from '@preact/signals';
import type { ServerMsg, Source, TrackInfo } from './api';
import { type Microphone, needsFilter, openMicrophone, updateFilter } from './microphone';
import { onDesktop, tellDesktop } from './native';
import { send } from './socket';
import * as sound from './sound';
import { changeSettings, settings, type SoundSettings } from './sound-settings';
import { channels, notify, select, shownId, speaking } from './store';

export type Status = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export const status = signal<Status>('idle');
export const channelId = signal<string | null>(null);
/** When we joined, in milliseconds. */
export const joinedAt = signal<number | null>(null);
export const session = signal<number | null>(null);
export const muted = signal(false);
/** Hears nothing. That also mutes us, because others would expect an answer. */
export const deafened = signal(false);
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

/** While we are alone in a conversation that we called. */
export const outgoing = signal<'ringing' | 'unanswered' | null>(null);
let outgoingTimer: number | undefined;
/** As long as the server lets it ring. */
const RING_FOR = 45_000;

/** Joins the call in a conversation, or starts one, which rings for the others. */
export async function call(id: string, starts: boolean) {
  const joining = join(id);
  if (starts) {
    outgoing.value = 'ringing';
    outgoingTimer = window.setTimeout(() => {
      if (outgoing.value) outgoing.value = 'unanswered';
    }, RING_FOR);
  }
  await joining;
}

/** Someone else is there now. */
export function answered() {
  clearTimeout(outgoingTimer);
  outgoing.value = null;
}

const VOLUMES = 'volumes';
/**
 * How loud we hear others: 1 is normal, 2 is the maximum. By the id of a person, `screen:` with
 * the id for the sound they share, and `SOUNDS`. Kept on this device.
 */
export const volumes = signal<Readonly<Record<string, number>>>(
  JSON.parse(localStorage.getItem(VOLUMES) ?? '{}'),
);
/** Stands for the soundboard. */
export const SOUNDS = 'sounds';
export const volumeOf = (whose: string) => volumes.value[whose] ?? 1;

export function setVolume(whose: string, volume: number) {
  volumes.value = { ...volumes.value, [whose]: volume };
  localStorage.setItem(VOLUMES, JSON.stringify(volumes.value));
  playHeard();
}

const TALK_KEY = 'push-to-talk-key';
/** Whether the microphone is only on while a key or button is held. */
export const pushToTalk = computed(() => settings.value.mode === 'key');

export interface Key {
  /** Where it is on the keyboard, whatever is printed on it. */
  code: string;
  label: string;
}

export const talkKey = signal<Key>(
  JSON.parse(localStorage.getItem(TALK_KEY) ?? 'null') ?? { code: 'Backquote', label: 'Left of 1' },
);
/** While the key or button is held. */
export const talking = signal(false);
/** Keeps the end of the last word. */
const TALK_TAIL = 200;
let talkTimer: number | undefined;

/** Also changes the call that we are in. */
export async function changeSound(change: Partial<SoundSettings>) {
  const { noise, echo, gain } = settings.value;
  changeSettings(change);
  updateMicrophone();
  updateFilter();
  playHeard();
  const now = settings.value;
  const same = noise === now.noise && echo === now.echo && gain === now.gain;
  if (!microphone || (same && microphone.filtered === needsFilter())) return;
  try {
    await replaceMicrophone(microphone.deviceId);
  } catch (e) {
    console.warn('Could not open the microphone again:', e);
    notify('This is used from your next call on');
  }
}

export function setTalkKey(key: Key) {
  talkKey.value = key;
  localStorage.setItem(TALK_KEY, JSON.stringify(key));
}

export function talk(on: boolean) {
  clearTimeout(talkTimer);
  if (on) {
    talking.value = true;
    updateMicrophone();
  } else if (talking.value) {
    talkTimer = window.setTimeout(() => {
      talking.value = false;
      updateMicrophone();
    }, TALK_TAIL);
  }
}

/** Whether a key would write something where the cursor is. */
function writes(e: KeyboardEvent): boolean {
  const field = (e.target as Element).closest?.('input, textarea, select');
  return !!field && e.key.length === 1 && !e.ctrlKey && !e.metaKey;
}

addEventListener('keydown', (e) => {
  if (!pushToTalk.value || channelId.value === null || e.code !== talkKey.value.code) return;
  if (writes(e) && !talking.value) return;
  e.preventDefault();
  if (!e.repeat) talk(true);
});
addEventListener('keyup', (e) => {
  if (e.code === talkKey.value.code) talk(false);
});
// Nobody tells us when the key is let go in another window, except our own app for Windows, Macs and Linux.
addEventListener('blur', () => {
  if (!onDesktop) talk(false);
});
effect(() => {
  const code = pushToTalk.value && channelId.value !== null ? talkKey.value.code : null;
  tellDesktop({ type: 'watch_key', code });
});

let microphone: Microphone | null = null;
let display: MediaStream | null = null;
let facing: 'user' | 'environment' = 'user';
let publisher: RTCPeerConnection | null = null;
let receiver: { pc: RTCPeerConnection; epoch: number } | null = null;
/** What we receive with sound in it. */
let heard: (TrackInfo & { track: MediaStreamTrack })[] = [];
/** Whether we were muted before we stopped hearing. */
let mutedBefore = false;
let slots: Record<Source, RTCRtpTransceiver> | null = null;
let attempts = 0;
/** Whether the server knows that we joined. After that, connecting again is no news to others. */
let joined = false;
let retryTimer: number | undefined;
/** Goes up on every join and leave, so slower steps notice they are outdated. */
let generation = 0;
/** Offers are handled strictly one after the other. */
let offers: Promise<void> = Promise.resolve();

/** Not from the start, because store.ts, which knows who is speaking, comes after this file. */
let watching: (() => void) | undefined;

export async function join(id: string) {
  if (channelId.value === id) return;
  leave();
  const current = ++generation;
  watching ??= effect(noticeVoices);
  channelId.value = id;
  joinedAt.value = Date.now();
  status.value = 'connecting';
  muted.value = false;
  deafened.value = false;

  const opened = await startMicrophone();
  if (current !== generation) return opened?.stop();
  microphone = opened;
  updateMicrophone();
  void recoverMicrophone();
  listenOnly.value = !opened;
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
  microphone?.stop();
  display?.getTracks().forEach((t) => t.stop());
  ownCamera.value?.stop();
  ownCamera.value = null;
  microphone = null;
  display = null;
  ownScreen.value = null;
  answered();
  channelId.value = null;
  joinedAt.value = null;
  status.value = 'idle';
}

export function setMuted(value: boolean) {
  muted.value = value;
  // Whoever speaks wants to hear the answer.
  if (!value) deafened.value = false;
  updateMicrophone();
  playHeard();
  sendState();
}

export function setDeafened(value: boolean) {
  if (value) mutedBefore = muted.value;
  deafened.value = value;
  setMuted(value || mutedBefore);
}

function updateMicrophone() {
  microphone?.enable(!muted.value && (!pushToTalk.value || talking.value));
}

/** Joins another channel in place of the current one, with everything that is turned on. */
function moveTo(id: string, bySelf: boolean) {
  if (channelId.value === id) return;
  if (shownId.value === channelId.value) void select(id);
  channelId.value = id;
  attempts = 0;
  if (!bySelf) {
    notify(`A moderator moved you to ${channels.value.find((c) => c.id === id)?.name ?? 'another channel'}`);
  }
  // Otherwise we are still asking for the microphone, and join when that is done.
  if (publisher || status.value === 'reconnecting') void negotiate();
}

export async function startShare() {
  const current = generation;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { max: 30 } },
      // Processing meant for speech ruins music and film sound.
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        // The others would hear themselves. Only some browsers can leave the call out.
        restrictOwnAudio: true,
      },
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

navigator.mediaDevices?.addEventListener('devicechange', () => {
  void recoverMicrophone();
  void updateOutputs();
});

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
    if (sound.byMicrophone) {
      // On Android, the microphone decides where the sound comes out. See sound.ts.
      await replaceMicrophone(id === sound.AUTOMATIC ? 'default' : { exact: id });
      sound.output.value = id;
    } else {
      await sound.sendTo(id);
    }
  } catch (e) {
    console.warn('Could not change the sound output:', e);
    notify('This phone did not allow changing the sound output');
  }
}

/** Goes up with every microphone we ask for during a call, since only the last one counts. */
let replacement = 0;

/** Opens the microphone again, with other settings or another device. */
async function replaceMicrophone(deviceId: ConstrainDOMString | undefined) {
  const current = generation;
  const mine = ++replacement;
  const opened = await openMicrophone(deviceId, sendMicrophone, recoverMicrophone);
  if (current !== generation || mine !== replacement) return opened.stop();
  const old = microphone;
  microphone = opened;
  updateMicrophone();
  // A connection that is being set up right now takes the new one by itself.
  await sendMicrophone();
  old?.stop();
}

/** The choice from the call before. Without it the browser takes its default. */
const chosenMicrophone = () => (sound.byMicrophone && sound.output.value ? sound.output.value : undefined);

let recovered = 0;

/**
 * Opens the microphone again after the system took it away. That happens when a headset is unplugged,
 * for example, or while the app is not on screen.
 */
async function recoverMicrophone() {
  // One that is taken away again and again has to wait for something to change.
  if (!microphone?.lost || Date.now() - recovered < 5000) return;
  recovered = Date.now();
  try {
    await replaceMicrophone(chosenMicrophone());
  } catch (e) {
    console.warn('Could not open the microphone again:', e);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  recovered = 0;
  void recoverMicrophone();
});

async function sendMicrophone() {
  await slots?.mic.sender.replaceTrack(microphone?.track ?? null);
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
    case 'voice_offer': {
      const current = publisher;
      offers = offers.then(async () => {
        // Otherwise it was for a call that we have left since.
        if (publisher === current) await acceptOffer(msg.epoch, msg.sdp, msg.tracks);
      });
      break;
    }
    case 'voice_ended':
      leave();
      notify(msg.message);
      break;
    case 'voice_moved':
      moveTo(msg.channel_id, msg.by_self);
      break;
    case 'voice_error':
      retry(publisher, msg.message);
      break;
  }
}

async function startMicrophone(): Promise<Microphone | null> {
  if (!navigator.mediaDevices) {
    notify('Browsers only allow the microphone over HTTPS or on localhost. You can listen only.');
    return null;
  }
  try {
    return await openMicrophone(chosenMicrophone(), sendMicrophone, recoverMicrophone);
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
  const mic = microphone?.track;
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

/** How long it takes to the server and back, in milliseconds. Nothing until that is known. */
export async function measurePing(): Promise<number | undefined> {
  const stats = [...((await publisher?.getStats()) ?? new Map()).values()];
  const used = stats.find((s) => s.type === 'transport')?.selectedCandidatePairId;
  const pair = stats.find((s) => s.type === 'candidate-pair' && (used ? s.id === used : s.nominated));
  // Not every browser measures the connection itself, but the server also reports on what we send.
  const seconds =
    pair?.currentRoundTripTime ?? stats.find((s) => s.type === 'remote-inbound-rtp' && s.roundTripTime)?.roundTripTime;
  return seconds === undefined ? undefined : Math.max(1, Math.round(seconds * 1000));
}

function sendState() {
  if (channelId.value) {
    send({
      type: 'voice_update',
      muted: muted.value,
      sharing: display !== null,
      camera: ownCamera.value !== null,
      deafened: deafened.value,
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
  heard = tracks.filter((t) => t.source === 'mic' || t.source === 'screen_audio');
  playHeard();
  screens.value = from('screen');
  cameras.value = from('camera');
}

function playHeard() {
  const wanted = heard.map(({ track, source, user_id }) => ({
    track,
    volume: volumeOf(source === 'screen_audio' ? `screen:${user_id}` : user_id),
    background: source === 'screen_audio',
  }));
  sound.playTracks(wanted, deafened.value);
  noticeVoices();
}

/** Tells sound.ts whether someone else in the call is speaking. */
function noticeVoices() {
  const now = speaking.value;
  sound.setVoices(heard.some((t) => t.source === 'mic' && now.has(t.session)));
}
