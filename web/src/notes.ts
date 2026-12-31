// The notes that buttons play. They are silent during a call, where others would hear them and
// where phones need the sound for themselves.

import { effect, signal } from '@preact/signals';
import * as voice from './voice';

const KEY = 'notes';
export const notesOn = signal(localStorage.getItem(KEY) !== 'off');

export function setNotes(on: boolean) {
  notesOn.value = on;
  localStorage.setItem(KEY, on ? 'on' : 'off');
}

/** Any of these sound well after one another. */
const SCALE = [262, 294, 330, 392, 440, 523, 587, 659];
const LOUDNESS = 0.06;
/** Open sound keeps a phone awake, so it is closed again soon. */
const CLOSE_AFTER = 2000;

let context: AudioContext | null = null;
let timer = 0;

function close() {
  clearTimeout(timer);
  void context?.close();
  context = null;
}

/** Plays a note of the scale. Browsers only allow it right after a click or key press. */
export function play(step: number, seconds = 0.12) {
  if (!notesOn.value || voice.channelId.value || !window.AudioContext) return;
  context ??= new AudioContext();
  const { currentTime: now } = context;
  const tone = context.createOscillator();
  const volume = context.createGain();
  tone.type = 'triangle';
  tone.frequency.value = SCALE[step % SCALE.length]!;
  volume.gain.setValueAtTime(LOUDNESS, now);
  volume.gain.exponentialRampToValueAtTime(0.0001, now + seconds);
  tone.connect(volume).connect(context.destination);
  tone.start(now);
  tone.stop(now + seconds);
  clearTimeout(timer);
  timer = window.setTimeout(close, CLOSE_AFTER);
}

/** Every button has a note of its own, which stays the same. */
function stepOf(button: Element): number {
  const name = button.getAttribute('aria-label') ?? button.textContent ?? '';
  return [...name].reduce((sum, c) => sum + c.codePointAt(0)!, 0);
}

export function startNotes() {
  document.addEventListener('click', ({ target }) => {
    const button = target instanceof Element && target.closest('button');
    // Clips would record it, and some buttons play something themselves.
    if (button && !button.closest('.clip, .sounds, .hold')) play(stepOf(button));
  });
  effect(() => {
    if (voice.channelId.value) close();
  });
}
