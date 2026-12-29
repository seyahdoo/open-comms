// Where the sound of a call comes out: the loudspeaker, the earpiece or a headset.
//
// Phones offer this to web apps in two very different ways:
// - iPhones list their outputs, and an audio element can be sent to one of them. That does nothing
//   for sound that comes straight from a WebRTC connection (https://bugs.webkit.org/320087), so
//   it takes a detour through Web Audio first. The permission for it needs a tap and belongs to one
//   element, which is why everyone in the call then shares a single element.
// - Chrome on Android only lists microphones. Each stands for a place to hold the phone, and opening
//   "Headset earpiece" moves the sound there too. `voice.ts` does that part.

import { signal } from '@preact/signals';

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

let tracks: MediaStreamTrack[] = [];
const players = new Map<string, HTMLAudioElement>();
let relay: {
  context: AudioContext;
  mix: MediaStreamAudioDestinationNode;
  player: HTMLAudioElement;
  sources: Map<string, MediaStreamAudioSourceNode>;
} | null = null;

// The system stops Web Audio for a phone call, for example.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && byElement && output.value !== AUTOMATIC) update();
});

/** Plays exactly the given tracks. */
export function playTracks(wanted: MediaStreamTrack[]) {
  tracks = wanted;
  update();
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
  if (id !== AUTOMATIC) {
    relay ??= createRelay();
    await relay.player.setSinkId(id);
  }
  output.value = id;
  update();
}

const EARPIECE = 'Phone (earpiece)';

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
  return { context, mix, player, sources: new Map<string, MediaStreamAudioSourceNode>() };
}

function update() {
  const relayed = byElement && output.value !== AUTOMATIC;
  updateRelay(relayed ? tracks : []);
  updatePlayers(relayed);
}

function updateRelay(wanted: MediaStreamTrack[]) {
  if (!relay) return;
  const { context, mix, player, sources } = relay;
  const keep = new Set(wanted.map((t) => t.id));
  for (const [id, source] of sources) {
    if (keep.has(id)) continue;
    source.disconnect();
    sources.delete(id);
  }
  for (const track of wanted) {
    if (sources.has(track.id)) continue;
    const source = context.createMediaStreamSource(new MediaStream([track]));
    source.connect(mix);
    sources.set(track.id, source);
  }
  if (wanted.length > 0) {
    context.resume().catch(() => {}); // Tried again when the app is back on screen.
    play(player);
  } else {
    player.pause();
    context.suspend().catch(() => {});
  }
}

/** While the relay plays, these are silent. Chrome feeds Web Audio only from tracks that play. */
function updatePlayers(muted: boolean) {
  const keep = new Set(tracks.map((t) => t.id));
  for (const [id, player] of players) {
    if (keep.has(id)) continue;
    player.srcObject = null;
    player.remove();
    players.delete(id);
  }
  players.forEach((player) => (player.muted = muted));
  for (const track of tracks) {
    if (players.has(track.id)) continue;
    const player = document.createElement('audio');
    player.muted = muted;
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
