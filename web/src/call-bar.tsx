// The call that we are in, while something else is on the screen.

import { computed, useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { Icon } from './icons';
import { Sheet } from './menu';
import { goBack, useLeaving } from './nav';
import { connected } from './socket';
import * as store from './store';
import * as voice from './voice';
import { VoiceButtons } from './voice-buttons';
import { VoiceChannel } from './voice-view';

/** On phones, the channel of our call, unless the call itself is on the screen. */
export const callElsewhere = computed(() => {
  const id = voice.channelId.value;
  return store.phone.value && id && id !== store.shownId.value ? id : undefined;
});

const PING_EVERY = 2000;

/** How far away the server is. Only for a call that is connected. */
function Ping() {
  const ping = useSignal<number | undefined>(undefined);
  useEffect(() => {
    let gone = false;
    const measure = async () => {
      const measured = await voice.measurePing();
      if (!gone) ping.value = measured;
    };
    void measure();
    const timer = setInterval(measure, PING_EVERY);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, []);
  if (ping.value === undefined) return null;
  return (
    <span class="ping" title="Ping: the time to the server and back">
      {ping.value} ms
    </span>
  );
}

/** How the call is, and where. */
function CallStatus({ id, onClick }: { id: string; onClick: () => void }) {
  const channel = store.channels.value.find((c) => c.id === id);
  const guild = store.guilds.value.find((g) => g.id === channel?.guild_id);
  const elsewhere = guild && guild.id !== store.guild.value?.id;
  // The server ends the call when the WebSocket drops, before the media connection notices.
  const status = connected.value ? voice.status.value : 'reconnecting';
  const labels = { idle: '', connecting: 'Connecting…', connected: 'Connected', reconnecting: 'Reconnecting…' };
  return (
    <button class="voice-status" onClick={onClick}>
      <span class="state">
        <strong class={status}>{labels[status]}</strong>
        {status === 'connected' && <Ping />}
      </span>
      <span class="name">
        {channel && store.titleOf(channel)}
        {elsewhere && ` · ${guild.name}`}
      </span>
    </button>
  );
}

/** Below the list of channels, whichever of them is open. Not on phones. */
export function VoiceBar() {
  const id = voice.channelId.value;
  if (!id) return null;
  return (
    <div class="voice-bar" role="group" aria-label="Voice controls">
      <CallStatus id={id} onClick={() => store.select(id)} />
      <VoiceButtons />
    </div>
  );
}

/** At the bottom of every page on phones. The whole call comes up from it. */
export function CallBar() {
  const id = callElsewhere.value;
  const { shown, leaving } = useLeaving(id);
  const open = useSignal(false);
  useEffect(() => {
    if (!id) open.value = false;
  }, [id]);
  if (!shown) return null;
  return (
    <>
      <div class={`voice-bar call-bar ${leaving ? 'gone' : ''}`} role="group" aria-label="Voice controls" inert={leaving}>
        <CallStatus id={shown} onClick={() => (open.value = true)} />
        <VoiceButtons few />
      </div>
      {id && open.value && <CallScreen id={id} onClose={() => (open.value = false)} />}
    </>
  );
}

function CallScreen({ id, onClose }: { id: string; onClose: () => void }) {
  const channel = store.channels.value.find((c) => c.id === id);
  if (!channel) return null;
  return (
    <Sheet label="Call" class="call-screen" onClose={onClose}>
      <div class="call-top">
        <button class="icon-button" aria-label="Make the call small" title="Make the call small" onClick={goBack}>
          <Icon name="chevron" />
        </button>
        <h1>{store.titleOf(channel)}</h1>
        {channel.guild_id === null && (
          <button
            class="icon-button"
            aria-label="Open the conversation"
            title="Open the conversation"
            onClick={() => store.select(id)}
          >
            <Icon name="chat" />
          </button>
        )}
      </div>
      <VoiceChannel key={id} channel={channel} />
    </Sheet>
  );
}
