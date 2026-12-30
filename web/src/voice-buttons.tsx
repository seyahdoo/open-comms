// The controls of the call that we are in.

import { useSignal } from '@preact/signals';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { Icon } from './icons';
import { Soundboard } from './soundboard';
import * as sound from './sound';
import * as store from './store';
import * as voice from './voice';

/** With `all`, also those that are only next to the call itself, where there is more room. */
export function VoiceButtons({ all }: { all?: boolean }) {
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
      {all && <Soundboard disabled={silenced} />}
      {all && !voice.listenOnly.value && <MicrophoneSettings />}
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

function MicrophoneSettings() {
  const dialog = useRef<HTMLDialogElement>(null);
  const choosing = useSignal(false);
  const on = voice.pushToTalk.value;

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
        aria-label="Microphone settings"
        title="Microphone settings"
        onClick={() => dialog.current?.showModal()}
      >
        <Icon name="settings" />
      </button>
      <dialog ref={dialog} aria-label="Microphone settings" onClose={() => (choosing.value = false)}>
        <form method="dialog">
          <h1>Microphone</h1>
          <label class="choice">
            <input type="radio" name="mode" checked={!on} onChange={() => voice.setPushToTalk(false)} />
            Always on, unless muted
          </label>
          <label class="choice">
            <input type="radio" name="mode" checked={on} onChange={() => voice.setPushToTalk(true)} />
            Push to talk
          </label>
          {on && (
            <>
              <p>
                Key: <strong>{voice.talkKey.value.label}</strong>{' '}
                <button type="button" class="link" onClick={() => (choosing.value = true)}>
                  {choosing.value ? 'Press a key…' : 'Change'}
                </button>
              </p>
              <small>
                The key only works while this window is in front. A key that writes something does not work in a
                text field. You can also hold the button next to the microphone.
              </small>
            </>
          )}
          <button class="primary">Done</button>
        </form>
      </dialog>
    </>
  );
}

function describe({ key, code }: KeyboardEvent): string {
  if (key === ' ') return 'Space';
  if (key.length === 1) return key.toUpperCase();
  // Such as `Dead`, for accents, which says nothing about which key it is.
  return ['Dead', 'Unidentified', 'Process'].includes(key) ? code : code.replace(/(Left|Right)$/, ' $1').trim();
}
