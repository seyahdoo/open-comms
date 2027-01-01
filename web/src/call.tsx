// Calls in conversations, which ring for the other people.

import { useEffect } from 'preact/hooks';
import type { Channel } from './api';
import { notifications } from './device';
import { Icon } from './icons';
import { inApp, onDesktop } from './native';
import { useLeaving } from './nav';
import { Avatar } from './profile';
import * as store from './store';
import * as voice from './voice';
import { VoiceChannel } from './voice-view';

/** On top of a conversation. Once there is a call, joining it is part of the panel. */
export function CallButton({ channel }: { channel: Channel }) {
  if (channel.guild_id !== null || channel.members.length < 2 || !store.may(channel, 'voice')) return null;
  if (voice.channelId.value === channel.id || store.rooms.value.get(channel.id)?.length) return null;
  return (
    <button class="icon-button" aria-label="Call" title="Call" onClick={() => store.call(channel)}>
      <Icon name="phone" />
    </button>
  );
}

/** The call in a conversation, above the messages. */
export function CallPanel({ channel }: { channel: Channel }) {
  const people = store.rooms.value.get(channel.id) ?? [];
  const joined = voice.channelId.value === channel.id;
  if (!people.length && !joined) return null;
  const { outgoing } = voice;
  return (
    <section class="call" aria-label="Call">
      {joined && outgoing.value && (
        <p role="status">
          {outgoing.value === 'ringing' ? `Calling ${store.titleOf(channel)}…` : 'No answer. You can wait here or leave.'}
        </p>
      )}
      <VoiceChannel channel={channel} inside />
    </section>
  );
}

/** Those who are calling us, on top of everything else. */
export function IncomingCalls() {
  const ringing = store.ringing.value.filter((r) => r.channel_id !== voice.channelId.value);
  const any = ringing.length > 0;
  useEffect(() => (any ? ring() : undefined), [any]);
  const { shown, leaving } = useLeaving(any ? ringing : undefined);
  if (!shown) return null;
  return (
    <div class={`incoming ${leaving ? 'gone' : ''}`} inert={leaving}>
      {shown.map(({ channel_id: id, name }) => {
        const channel = store.channels.value.find((c) => c.id === id);
        return (
          <div key={id} role="alertdialog" aria-label={`${name} is calling`}>
            <Avatar name={name} />
            <span class="name">
              <strong>{name}</strong> is calling
              {channel?.kind === 'group' && <small>{store.titleOf(channel)}</small>}
            </span>
            <button onClick={() => store.decline(id)}>Decline</button>
            <button class="primary" onClick={() => store.answer(id)}>
              Answer
            </button>
          </div>
        );
      })}
    </div>
  );
}

const RING_EVERY = 3;

/** Rings until the returned function is called. Browsers keep it silent before the first click. */
function ring(): () => void {
  // In the background, our own app for Android rings by itself.
  if (inApp && !onDesktop && document.hidden && notifications.value === 'on') return () => {};
  const context = new AudioContext();
  // Two short notes, twice, and then a pause. A loop goes on evenly in background tabs too.
  const buffer = context.createBuffer(1, context.sampleRate * RING_EVERY, context.sampleRate);
  const samples = buffer.getChannelData(0);
  const notes = [
    [0, 660],
    [0.2, 880],
    [0.6, 660],
    [0.8, 880],
  ] as const;
  for (const [start, pitch] of notes) {
    const from = Math.round(start * context.sampleRate);
    for (let i = 0; i < context.sampleRate * 0.35; i++) {
      const t = i / context.sampleRate;
      samples[from + i]! += 0.15 * Math.min(1, t * 100) * Math.exp(-t * 9) * Math.sin(2 * Math.PI * pitch * t);
    }
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(context.destination);
  source.start();
  const shake = () => navigator.userActivation?.hasBeenActive && navigator.vibrate?.([200, 100, 200]);
  shake();
  const timer = setInterval(shake, RING_EVERY * 1000);
  return () => {
    clearInterval(timer);
    void context.close();
  };
}
