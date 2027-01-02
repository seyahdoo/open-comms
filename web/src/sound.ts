// Where the sound of a call comes out: the loudspeaker, the earpiece or a headset.
//
// Phones offer this to web apps in two very different ways:
// - iPhones list their outputs, and an audio element can be sent to one of them. That does nothing
//   for sound that comes straight from a WebRTC connection (https://bugs.webkit.org/320087), so
//   it takes a detour through Web Audio first. The permission for it needs a tap and belongs to one
//   element, which is why everyone in the call then shares a single element.
// - Chrome on Android only lists microphones. Each stands for a place to hold the phone, and opening
//   "Headset earpiece" moves the sound there too. `voice.ts` does that part.
//
// The detour through Web Audio also makes single people louder than normal, or quieter on iPhones,
// which ignore the volume of an audio element.
//
// While someone speaks, everything else gets quieter. While nobody does, there can be a very quiet
// noise, so that the call does not seem dead.

import { signal } from '@preact/signals';
import { settings } from './sound-settings';

/** Lets the system decide: a connected headset, otherwise the loudspeaker. */
export const AUTOMATIC = '';

export interface Output {
  id: string;
  label: string;
}

/** What this device lets us choose from. Stays empty where there is no choice. */
export const outputs = signal<Output[]>([]);
/** The chosen output. It is kept for the next call, until the app is closed. */
export const output = signal(AUTOMATIC);
/** True when the browser refuses to play sound until the user clicks something. */
export const soundBlocked = signal(false);

/** Only iPhones and iPads have `standalone`. */
const byElement = 'standalone' in navigator && 'setSinkId' in HTMLMediaElement.prototype;
export const byMicrophone = /Android/.test(navigator.userAgent);

/** Something to play. A volume of 1 is normal, 0 is silent and 2 is the maximum. */
export interface Playing {
  track: MediaStreamTrack;
  volume: number;
  /** Not a voice, so it makes room for voices. */
  background: boolean;
}

const canSetVolume = (() => {
  const test = document.createElement('audio');
  test.volume = 0.5;
  return test.volume === 0.5;
})();

let playing: Playing[] = [];
/** Whether nothing of the call is to be heard. */
let deaf = false;
/** The sounds of the soundboard that are playing. */
const clips = new Set<{ gain: GainNode; volume: number }>();
const players = new Map<string, HTMLAudioElement>();
let relay: {
  context: AudioContext;
  mix: MediaStreamAudioDestinationNode;
  player: HTMLAudioElement;
  sources: Map<string, { source: MediaStreamAudioSourceNode; gain: GainNode }>;
  /** The noise, once it was needed. */
  comfort: GainNode | null;
} | null = null;

/** Whether someone else is speaking. */
let voices = false;
/** What is left of everything in the background at the moment. */
let room = 1;
/** And while someone speaks. */
const DUCKED = 0.3;
/** Pauses between sentences are shorter than this. In milliseconds, like the others. */
const DUCK_HOLD = 700;
const DUCK_DOWN = 150;
const DUCK_UP = 600;
const DUCK_STEP = 30;
let duckHold: number | undefined;
let duckSteps: number | undefined;

/** Someone else started to speak, or nobody does any more. */
export function setVoices(speaking: boolean) {
  if (voices === speaking) return;
  voices = speaking;
  updateComfort();
  clearTimeout(duckHold);
  if (speaking) duck();
  else duckHold = window.setTimeout(duck, DUCK_HOLD);
}

const roomNow = () => (voices && settings.value.ducking ? DUCKED : 1);

/** Moves the background to where it should be, in small steps that nobody notices. */
function duck() {
  clearInterval(duckSteps);
  duckSteps = window.setInterval(() => {
    const target = roomNow();
    const step = ((1 - DUCKED) * DUCK_STEP) / (target < room ? DUCK_DOWN : DUCK_UP);
    room = target < room ? Math.max(target, room - step) : Math.min(target, room + step);
    if (room === target) clearInterval(duckSteps);
    applyVolumes();
  }, DUCK_STEP);
}

/** How loud something is right now. */
const levelOf = ({ volume, background }: Playing) => (background ? volume * room : volume);

function applyVolumes() {
  for (const wanted of playing) {
    const level = levelOf(wanted);
    const player = players.get(wanted.track.id);
    if (player) player.volume = Math.min(1, level);
    const gain = relay?.sources.get(wanted.track.id)?.gain;
    if (gain) gain.gain.value = level;
  }
  for (const { gain, volume } of clips) gain.gain.value = volume * room;
}

/** About 60 decibels below the loudest possible sound. */
const COMFORT_LEVEL = 0.001;
/** In seconds. Slow enough that it does not sound like a switch. */
const COMFORT_FADE = 0.25;

/** Whether there should be a noise in the pauses, which takes a call with someone in it. */
const wantsComfort = () => settings.value.softNoise && !deaf && playing.some((p) => !p.background);

function updateComfort() {
  if (!relay) return;
  const wanted = wantsComfort();
  if (wanted) relay.comfort ??= createComfort(relay.context, relay.mix);
  const { context, comfort } = relay;
  comfort?.gain.setTargetAtTime(wanted && !voices ? COMFORT_LEVEL : 0, context.currentTime, COMFORT_FADE);
}

/** Noise like that of a quiet room, with less of the high tones that make it a hiss. */
function createComfort(context: AudioContext, mix: AudioNode): GainNode {
  const buffer = context.createBuffer(1, context.sampleRate * 5, context.sampleRate);
  const samples = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < samples.length; i++) {
    last = last * 0.9 + (Math.random() * 2 - 1) * 0.75; // About as loud as 1 on average.
    samples[i] = last;
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  const gain = context.createGain();
  gain.gain.value = 0;
  source.connect(gain).connect(mix);
  source.start();
  return gain;
}

// The system stops Web Audio for a phone call, for example.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && relay) update();
});

/** Plays exactly the given tracks. */
export function playTracks(wanted: Playing[], deafened: boolean) {
  playing = wanted;
  deaf = deafened;
  if (room !== roomNow()) duck();
  update();
}

/** Sounds of the soundboard that have been loaded, by id. */
const loaded = new Map<string, Promise<ArrayBuffer>>();

async function load(id: string): Promise<ArrayBuffer> {
  const response = await fetch(`/api/sounds/${id}`);
  if (!response.ok) throw new Error(`The server answered ${response.status}`);
  return response.arrayBuffer();
}

/** Plays a sound of the soundboard where the call is heard. */
export async function playClip(id: string, volume: number) {
  if (deaf || volume === 0) return;
  if (!loaded.has(id)) loaded.set(id, load(id));
  let data: ArrayBuffer;
  try {
    data = await loaded.get(id)!;
  } catch (e) {
    loaded.delete(id);
    return console.warn('Could not load a sound:', e);
  }
  relay ??= createRelay();
  const { context, mix } = relay;
  const source = context.createBufferSource();
  source.buffer = await context.decodeAudioData(data.slice(0)); // Takes the data for itself.
  const gain = context.createGain();
  gain.gain.value = volume * room;
  source.connect(gain).connect(mix);
  const clip = { gain, volume };
  clips.add(clip);
  update();
  source.onended = () => {
    gain.disconnect();
    clips.delete(clip);
    update();
  };
  source.start();
}

/** Called from a click, which is what browsers wait for before playing sound. */
export function enableSound() {
  soundBlocked.value = false;
  players.forEach(play);
  update();
}

/** Looks up the outputs. Phones only name them while the microphone is in use. */
export async function findOutputs() {
  if (!byElement && !byMicrophone) return;
  const kind = byElement ? 'audiooutput' : 'audioinput';
  const found = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === kind && d.label && d.deviceId && d.deviceId !== 'default')
    .map((d) => ({ id: d.deviceId, label: describe(d.label) }));
  // Without an earpiece in the list, these are ordinary microphones.
  const usable = byElement ? found.length > 1 : found.some((o) => o.label === EARPIECE);
  outputs.value = usable ? found : [];
}

/** Sends the sound to an output, on iPhones. Has to be called directly from a click. */
export async function sendTo(id: string) {
  if (!byElement) return;
  if (id !== AUTOMATIC) relay ??= createRelay();
  // An empty id is the usual output. The relay may go on for someone with a volume of their own.
  await relay?.player.setSinkId(id);
  output.value = id;
  update();
}

const EARPIECE = 'Phone (earpiece)';

/** Whether the phone is held to the ear, as far as we can tell from the name. */
export const atEar = () => outputs.value.find((o) => o.id === output.value)?.label === EARPIECE;

/** iPhones translate these names into the language of the phone. Those are shown as they are. */
function describe(label: string): string {
  if (/earpiece|receiver/i.test(label)) return EARPIECE;
  return /^speaker(phone)?$/i.test(label) ? 'Speaker' : label;
}

function createRelay() {
  const context = new AudioContext();
  const mix = context.createMediaStreamDestination();
  const player = document.createElement('audio');
  player.srcObject = mix.stream;
  document.body.append(player);
  return { context, mix, player, sources: new Map(), comfort: null };
}

/** Whether something has to take the detour through Web Audio. */
function takesDetour({ volume, background }: Playing): boolean {
  if (volume === 0) return false;
  if (background && settings.value.ducking && !canSetVolume) return true;
  if (byElement && output.value !== AUTOMATIC) return true;
  return volume > 1 || (volume !== 1 && !canSetVolume);
}

function update() {
  updateRelay(playing.filter(takesDetour));
  updatePlayers();
}

function updateRelay(wanted: Playing[]) {
  if (!relay) {
    if (!wanted.length && !wantsComfort()) return;
    relay = createRelay();
  }
  const { context, mix, player, sources } = relay;
  const keep = new Set(wanted.map((p) => p.track.id));
  for (const [id, { source, gain }] of sources) {
    if (keep.has(id)) continue;
    source.disconnect();
    gain.disconnect();
    sources.delete(id);
  }
  for (const next of wanted) {
    const { track } = next;
    let entry = sources.get(track.id);
    if (!entry) {
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const gain = context.createGain();
      source.connect(gain).connect(mix);
      entry = { source, gain };
      sources.set(track.id, entry);
    }
    entry.gain.gain.value = levelOf(next);
  }
  player.muted = deaf;
  updateComfort();
  if (wanted.length > 0 || clips.size > 0 || wantsComfort()) {
    context.resume().catch(() => {}); // Tried again when the app is back on screen.
    play(player);
  } else {
    player.pause();
    context.suspend().catch(() => {});
  }
}

/**
 * One element for each track. Those that take the detour are silent here, but still play, because
 * Chrome feeds Web Audio only from tracks that do.
 */
function updatePlayers() {
  const keep = new Set(playing.map((p) => p.track.id));
  for (const [id, player] of players) {
    if (keep.has(id)) continue;
    player.srcObject = null;
    player.remove();
    players.delete(id);
  }
  for (const wanted of playing) {
    const { track, volume } = wanted;
    let player = players.get(track.id);
    const isNew = !player;
    player ??= document.createElement('audio');
    player.muted = deaf || volume === 0 || takesDetour(wanted);
    player.volume = Math.min(1, levelOf(wanted));
    if (!isNew) continue;
    player.srcObject = new MediaStream([track]);
    // Safari only plays elements that are part of the page.
    document.body.append(player);
    players.set(track.id, player);
    play(player);
  }
}

function play(player: HTMLAudioElement) {
  player.play().catch((e: DOMException) => {
    if (e.name === 'NotAllowedError') soundBlocked.value = true;
  });
}
