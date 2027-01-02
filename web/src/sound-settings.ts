// What happens to the sound of a call on this device. Chosen in voice-buttons.tsx.

import { signal } from '@preact/signals';

export interface SoundSettings {
  /** When the microphone is on: always, while we speak, or while a key or button is held. */
  mode: 'open' | 'voice' | 'key';
  /** Strong is our own, in microphone-filter.ts. Basic is what the browser has. */
  noise: 'strong' | 'basic' | 'off';
  /** Whether what comes out of the loudspeaker is taken out of the microphone again. */
  echo: boolean;
  /** Whether quiet and loud voices are brought to about the same volume. */
  gain: boolean;
  /** Whether shared screens and the soundboard are quieter while someone speaks. */
  ducking: boolean;
  /** Whether there is a very quiet noise while nobody speaks, so that the call does not seem dead. */
  softNoise: boolean;
}

const SETTINGS = 'sound-settings';
/** Push to talk had a place of its own before there were other choices. */
const PUSH_TO_TALK = 'push-to-talk';

/**
 * Phones stop Web Audio in the background and while the screen is off, and iPhones let it crackle
 * while the microphone is on. So there, whatever needs it is off until someone turns it on.
 */
const isPhone = /Android/.test(navigator.userAgent) || 'standalone' in navigator;

function load(): SoundSettings {
  const saved = JSON.parse(localStorage.getItem(SETTINGS) ?? '{}');
  const pushed = localStorage.getItem(PUSH_TO_TALK) === 'on';
  return {
    mode: pushed ? 'key' : isPhone ? 'open' : 'voice',
    noise: isPhone ? 'basic' : 'strong',
    echo: true,
    gain: true,
    ducking: true,
    // It was called `comfort` while computers started with it, and was then saved with any other
    // change. Only on phones does that mean that someone turned it on.
    softNoise: isPhone && saved.comfort === true,
    ...saved,
  };
}

export const settings = signal(load());

export function changeSettings(change: Partial<SoundSettings>) {
  settings.value = { ...settings.value, ...change };
  localStorage.setItem(SETTINGS, JSON.stringify(settings.value));
}
