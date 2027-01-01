// Short sounds of a guild, which people can play to everyone in a call.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Guild, type Sound } from './api';
import { ask } from './confirm';
import { Icon } from './icons';
import { send } from './socket';
import * as store from './store';
import * as voice from './voice';
import { Volume } from './voice-person';

/** The button for it during a call. Conversations outside of guilds have no sounds. */
export function Soundboard({ disabled }: { disabled: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const channel = store.channels.value.find((c) => c.id === voice.channelId.value);
  const guild = store.guilds.value.find((g) => g.id === channel?.guild_id);
  if (!guild) return null;
  return (
    <>
      <button
        class="icon-button"
        aria-label="Soundboard"
        title="Soundboard"
        disabled={disabled}
        onClick={() => dialog.current?.showModal()}
      >
        <Icon name="music" />
      </button>
      <dialog ref={dialog} aria-label="Soundboard">
        <form method="dialog">
          <h1>Soundboard</h1>
          {guild.sounds.length > 0 ? (
            <div class="sounds">
              {guild.sounds.map((s) => (
                <button key={s.id} type="button" onClick={() => send({ type: 'play_sound', sound_id: s.id })}>
                  {s.name}
                </button>
              ))}
            </div>
          ) : (
            <p>
              There are no sounds yet.
              {store.allows(guild, store.me.value?.id, 'manage_emoji')
                ? ' Click the name of the guild above the channels to add some.'
                : ' Whoever manages the emoji of this guild can add some.'}
            </p>
          )}
          <Volume whose={voice.SOUNDS} label="Volume of all sounds" />
          <small>Everyone in the call hears the sounds. The volume is only for you.</small>
          <button class="primary">Done</button>
        </form>
      </dialog>
    </>
  );
}

const RATE = 32_000;
const MAX_SECONDS = 10;
const MAX_FILE = 20 * 1024 * 1024;

/** Turns any sound that this browser can read into one that all browsers can. */
async function makeSound(file: File): Promise<Blob> {
  if (file.size > MAX_FILE) throw new Error('That file is too large');
  let sound: AudioBuffer;
  try {
    // Converts it to this rate.
    sound = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error('Your browser cannot read that sound');
  }
  if (sound.duration > MAX_SECONDS) throw new Error('Sounds can be up to 10 seconds long');
  // One channel is enough, and leaves room for more seconds.
  const mixer = new OfflineAudioContext(1, sound.length, RATE);
  const source = mixer.createBufferSource();
  source.buffer = sound;
  source.connect(mixer.destination);
  source.start();
  return wav((await mixer.startRendering()).getChannelData(0));
}

function wav(samples: Float32Array): Blob {
  const data = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at: number, value: string) =>
    [...value].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  data.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true); // Not compressed.
  data.setUint16(22, 1, true); // One channel.
  data.setUint32(24, RATE, true);
  data.setUint32(28, RATE * 2, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  text(36, 'data');
  data.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => data.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return new Blob([data.buffer], { type: 'audio/wav' });
}

interface Props {
  guild: Guild;
  /** Runs an action and shows its error, if any. */
  run: (action: () => Promise<void>) => Promise<void>;
}

/** The sounds of a guild, in its window. */
export function GuildSounds({ guild, run }: Props) {
  const manages = store.allows(guild, store.me.value?.id, 'manage_emoji');
  const file = useRef<HTMLInputElement>(null);
  const name = useSignal('');
  const busy = useSignal(false);
  if (!manages && !guild.sounds.length) return null;

  async function add(e: SubmitEvent) {
    e.preventDefault();
    busy.value = true;
    await run(async () => {
      const chosen = file.current!.files![0];
      if (!chosen) throw new Error('Choose a sound first');
      await api.addSound(guild.id, name.value, await makeSound(chosen));
      file.current!.value = '';
      name.value = '';
    });
    busy.value = false;
  }

  async function remove(sound: Sound) {
    if (!(await ask(`Delete the sound ${sound.name}?`, 'Delete'))) return;
    void run(() => api.removeSound(guild.id, sound.id));
  }

  return (
    <section class="groups">
      <h2>Soundboard{guild.sounds.length > 0 && ` (${guild.sounds.length})`}</h2>
      <p>
        <small>Sounds of up to 10 seconds, which everyone can play during a call.</small>
      </p>
      {guild.sounds.length > 0 && (
        <ul class="emoji-list sound-list">
          {guild.sounds.map((sound) => (
            <li key={sound.id}>
              <span class="name">{sound.name}</span>
              <button
                class="icon-button"
                aria-label={`Listen to ${sound.name}`}
                title="Listen"
                onClick={() => run(() => new Audio(`/api/sounds/${sound.id}`).play())}
              >
                <Icon name="speaker" />
              </button>
              {manages && (
                <button
                  class="icon-button"
                  aria-label={`Delete ${sound.name}`}
                  title="Delete"
                  onClick={() => remove(sound)}
                >
                  <Icon name="trash" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {manages && (
        <form onSubmit={add}>
          <input
            ref={file}
            type="file"
            accept="audio/*"
            aria-label="File for a new sound"
            onChange={(e) => {
              const chosen = e.currentTarget.files![0];
              if (chosen && !name.value) name.value = chosen.name.replace(/\.\w+$/, '').slice(0, 32);
            }}
          />
          <div class="inline-form">
            <input
              aria-label="Name of the new sound"
              placeholder="Name"
              autocomplete="off"
              maxLength={32}
              value={name.value}
              onInput={(e) => (name.value = e.currentTarget.value)}
              required
            />
            <button class="primary" disabled={busy.value}>
              Add sound
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
