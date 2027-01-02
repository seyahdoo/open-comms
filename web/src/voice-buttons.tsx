// The controls of the call that we are in.

import { useSignal } from '@preact/signals';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { Icon } from './icons';
import { Soundboard } from './soundboard';
import { filterFailed } from './microphone';
import { onDesktop } from './native';
import * as sound from './sound';
import { settings, type SoundSettings } from './sound-settings';
import * as store from './store';
import * as voice from './voice';

/**
 * With `all`, also those that are only next to the call itself, where there is more room.
 * With `few`, only what has to be at hand.
 */
export function VoiceButtons({ all, few }: { all?: boolean; few?: boolean }) {
  const sharing = voice.ownScreen.value !== null;
  const camera = voice.ownCamera.value !== null;
  const silenced = isSilenced();
  const muted = voice.muted.value || voice.listenOnly.value || silenced;
  const deafened = voice.deafened.value;
  const label = voice.listenOnly.value
    ? 'No microphone'
    : silenced
      ? 'Muted by a moderator'
      : muted
        ? 'Unmute'
        : 'Mute';
  return (
    <div class="voice-buttons">
      {voice.pushToTalk.value && !muted && <TalkButton />}
      <button
        class={`icon-button ${muted ? 'off' : ''}`}
        aria-label={label}
        title={label}
        disabled={voice.listenOnly.value || silenced}
        onClick={() => voice.setMuted(!voice.muted.value)}
      >
        <Icon name={muted ? 'micOff' : 'mic'} />
      </button>
      {!few && (
        <>
          <button
            class={`icon-button ${deafened ? 'off' : ''}`}
            aria-label={deafened ? 'Undeafen' : 'Deafen'}
            title={deafened ? 'Undeafen' : 'Deafen: hear nobody'}
            onClick={() => voice.setDeafened(!deafened)}
          >
            <Icon name={deafened ? 'headphonesOff' : 'headphones'} />
          </button>
          <button
            class={`icon-button ${camera ? 'on' : ''}`}
            aria-label={camera ? 'Turn camera off' : 'Turn camera on'}
            title={camera ? 'Turn camera off' : 'Turn camera on'}
            disabled={!navigator.mediaDevices || voice.cameraBusy.value}
            onClick={camera ? voice.stopCamera : voice.startCamera}
          >
            <Icon name={camera ? 'camera' : 'cameraOff'} />
          </button>
          {/* Phones cannot. Leaving it out makes room for the others. */}
          {voice.canShare && (
            <button
              class={`icon-button ${sharing ? 'on' : ''}`}
              aria-label={sharing ? 'Stop sharing' : 'Share screen'}
              title={sharing ? 'Stop sharing' : 'Share screen'}
              onClick={sharing ? voice.stopShare : voice.startShare}
            >
              <Icon name="screen" />
            </button>
          )}
          <SoundOutput />
        </>
      )}
      {all && <Soundboard disabled={silenced} />}
      {all && <SoundOptions />}
      <button class="icon-button danger" aria-label="Leave voice" title="Leave voice" onClick={voice.leave}>
        <Icon name="leave" />
      </button>
    </div>
  );
}

/** Loudspeaker or earpiece. Only phones offer the choice. */
function SoundOutput() {
  const dialog = useRef<HTMLDialogElement>(null);
  const chosen = sound.output.value;
  if (voice.listenOnly.value) return null;
  if (sound.outputs.value.length === 0 && chosen === sound.AUTOMATIC) return null;
  const choices = [{ id: sound.AUTOMATIC, label: 'Automatic' }, ...sound.outputs.value];
  return (
    <>
      <button
        class={`icon-button ${chosen === sound.AUTOMATIC ? '' : 'on'}`}
        aria-label="Sound output"
        title="Sound output"
        onClick={() => dialog.current?.showModal()}
      >
        <Icon name="speaker" />
      </button>
      <dialog ref={dialog} aria-label="Sound output">
        <form method="dialog">
          <h1>Sound output</h1>
          <div class="outputs">
            {choices.map((o) => (
              // The buttons close the dialog, like every button in this kind of form.
              <button
                key={o.id}
                class={o.id === chosen ? 'primary' : ''}
                aria-pressed={o.id === chosen}
                onClick={() => voice.setOutput(o.id)}
              >
                {o.label}
              </button>
            ))}
          </div>
          <button class="link">Cancel</button>
        </form>
      </dialog>
    </>
  );
}

/** Whether a moderator muted us. */
function isSilenced(): boolean {
  const people = store.rooms.value.get(voice.channelId.value ?? '') ?? [];
  return people.some((p) => p.session === voice.session.value && p.silenced);
}

/** For touch screens, and for whoever prefers the mouse. The key does the same. */
function TalkButton() {
  const talking = voice.talking.value;
  const { label } = voice.talkKey.value;
  return (
    <button
      class={`talk ${talking ? 'on' : ''}`}
      title={`Or hold the key: ${label}`}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        voice.talk(true);
      }}
      // Also called when the pointer is taken away, for example by a gesture.
      onLostPointerCapture={() => voice.talk(false)}
      onContextMenu={(e) => e.preventDefault()}
    >
      {talking ? 'Talking' : 'Hold to talk'}
    </button>
  );
}

const MODES: [SoundSettings['mode'], string][] = [
  ['voice', 'When I speak'],
  ['open', 'Always, unless muted'],
  ['key', 'Push to talk'],
];

const NOISE: [SoundSettings['noise'], string][] = [
  ['strong', 'Strong: noise and typing'],
  ['basic', 'Basic: what the browser offers'],
  ['off', 'Off'],
];

function SoundOptions() {
  const dialog = useRef<HTMLDialogElement>(null);
  const choosing = useSignal(false);

  // Right away, so that even a quick key press is noticed.
  useLayoutEffect(() => {
    if (!choosing.value) return;
    const choose = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      // Escape closes windows, so it cannot be used.
      if (e.key !== 'Escape' && e.code) voice.setTalkKey({ code: e.code, label: describe(e) });
      choosing.value = false;
    };
    window.addEventListener('keydown', choose, true);
    return () => window.removeEventListener('keydown', choose, true);
  }, [choosing.value]);

  return (
    <>
      <button
        class="icon-button"
        aria-label="Sound settings"
        title="Sound settings"
        onClick={() => dialog.current?.showModal()}
      >
        <Icon name="settings" />
      </button>
      <dialog ref={dialog} aria-label="Sound settings" onClose={() => (choosing.value = false)}>
        <form method="dialog">
          <h1>Sound settings</h1>
          <fieldset>
            <legend>Your microphone is on</legend>
            {MODES.map(([mode, label]) => (
              <label key={mode} class="choice">
                <input
                  type="radio"
                  name="mode"
                  checked={settings.value.mode === mode}
                  onChange={() => voice.changeSound({ mode })}
                />
                {label}
              </label>
            ))}
          </fieldset>
          {voice.pushToTalk.value && (
            <>
              <p>
                Key: <strong>{voice.talkKey.value.label}</strong>{' '}
                <button type="button" class="link" onClick={() => (choosing.value = true)}>
                  {choosing.value ? 'Press a key…' : 'Change'}
                </button>
              </p>
              <small>
                {onDesktop
                  ? 'The key also works while you are in another program, which notices it too. '
                  : 'The key only works while this window is in front. '}
                A key that writes something does not work in a text field here. You can also hold the button next
                to the microphone.
              </small>
            </>
          )}
          <fieldset>
            <legend>Remove noise</legend>
            {NOISE.map(([noise, label]) => (
              <label key={noise} class="choice">
                <input
                  type="radio"
                  name="noise"
                  checked={settings.value.noise === noise}
                  onChange={() => voice.changeSound({ noise })}
                />
                {label}
              </label>
            ))}
            <small>To play music for others, choose "Always" and "Off".</small>
          </fieldset>
          {filterFailed.value && (
            <p>This browser could not start the strong noise removal, so its own is used instead.</p>
          )}
          <fieldset>
            <legend>More</legend>
            <Switch name="echo" label="Remove echo of the others" />
            <Switch name="gain" label="Even out how loud I am" />
            <Switch name="ducking" label="Quieter screens and sounds while someone speaks" />
            <Switch name="softNoise" label="Soft noise while nobody speaks" />
          </fieldset>
          <button class="primary">Done</button>
        </form>
      </dialog>
    </>
  );
}

function Switch({ name, label }: { name: 'echo' | 'gain' | 'ducking' | 'softNoise'; label: string }) {
  return (
    <label class="choice">
      <input
        type="checkbox"
        checked={settings.value[name]}
        onChange={(e) => voice.changeSound({ [name]: e.currentTarget.checked })}
      />
      {label}
    </label>
  );
}

function describe({ key, code }: KeyboardEvent): string {
  if (key === ' ') return 'Space';
  if (key.length === 1) return key.toUpperCase();
  // Such as `Dead`, for accents, which says nothing about which key it is.
  return ['Dead', 'Unidentified', 'Process'].includes(key) ? code : code.replace(/(Left|Right)$/, ' $1').trim();
}
