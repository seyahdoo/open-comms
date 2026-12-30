import { Fragment } from 'preact';
import { useRef } from 'preact/hooks';
import { Account } from './account';
import { ChannelIcon, ChannelSettings, PinnedMessages, Topic } from './channel';
import * as device from './device';
import { Conversations, NewChat, NoConversation } from './direct';
import { ForumChannel } from './forum';
import { ForwardDialog } from './forward';
import { GuildHeader, GuildRail, Invite, NoGuild } from './guilds';
import { Icon } from './icons';
import { TimeDialog } from './later';
import { NotificationChoice } from './mention';
import { SearchButton } from './search';
import { ResetPassword, resetCode, SignIn } from './sign-in';
import { connected } from './socket';
import { GuildChannels } from './sections';
import * as sound from './sound';
import { StatusSigns } from './status';
import * as store from './store';
import { TextChannel } from './text';
import * as voice from './voice';
import { VoiceChannel } from './voice-view';

export function App() {
  const user = store.me.value;
  return (
    <>
      {resetCode.value ? (
        <ResetPassword />
      ) : user === undefined ? null : user ? (
        <Main />
      ) : (
        <SignIn />
      )}
      {store.toast.value && (
        <div class="toast" role="alert" onClick={() => (store.toast.value = null)}>
          {store.toast.value}
        </div>
      )}
    </>
  );
}

function Main() {
  const { menuOpen } = store;
  const channel = store.selected.value;

  return (
    <div class={`layout ${menuOpen.value ? 'menu-open' : ''}`}>
      <Sidebar />
      <div class="scrim" onClick={() => (menuOpen.value = false)} />
      <main class="content">
        <header>
          <button
            class="icon-button menu-button"
            aria-label="Channels"
            aria-expanded={menuOpen.value}
            onClick={() => (menuOpen.value = true)}
          >
            <Icon name="menu" />
          </button>
          {channel && <ChannelIcon channel={channel} />}
          <h1>{channel && store.titleOf(channel)}</h1>
          {channel?.kind === 'direct' && <StatusSigns name={store.titleOf(channel)} text />}
          {!connected.value && <span class="offline">Reconnecting…</span>}
          {store.loaded.value && <SearchButton />}
          {channel && (
            <Fragment key={channel.id}>
              {channel.kind !== 'voice' && <NotificationChoice channel={channel} />}
              {channel.kind !== 'voice' && <PinnedMessages channel={channel} />}
              <ChannelSettings channel={channel} />
            </Fragment>
          )}
        </header>
        {channel && <Topic key={channel.id} channel={channel} />}
        {store.loaded.value && !channel && store.inDirect.value && <NoConversation />}
        {store.loaded.value && !channel && !store.guilds.value.length && !store.inDirect.value && (
          <NoGuild />
        )}
        {channel?.kind === 'voice' && <VoiceChannel key={channel.id} channel={channel} />}
        {channel?.kind === 'forum' && <ForumChannel key={channel.id} channel={channel} />}
        {channel && channel.kind !== 'voice' && channel.kind !== 'forum' && (
          <TextChannel key={channel.id} channel={channel} />
        )}
      </main>
    </div>
  );
}

function Sidebar() {
  const guild = store.guild.value;
  const direct = store.inDirect.value;
  return (
    <div class="sidebar">
      <GuildRail />
      <TimeDialog />
      <ForwardDialog />
      <nav class="guild-side" aria-label="Channels">
        <div class="brand">
          {guild ? (
            <GuildHeader key={guild.id} guild={guild} />
          ) : (
            <span class="name">{direct ? 'Direct messages' : 'Open Comms'}</span>
          )}
          {direct && <NewChat />}
          <DeviceButtons />
        </div>
        <div class="channels">
          {direct && <Conversations />}
          {guild && <GuildChannels key={guild.id} guild={guild} />}
        </div>
        <VoiceBar />
        <div class="account">
          <Account />
          {guild && store.allows(guild, store.me.value?.id, 'invite') && <Invite key={guild.id} guild={guild} />}
          <button class="link" onClick={store.signOut}>
            Sign out
          </button>
        </div>
      </nav>
    </div>
  );
}

/** Installing the app and turning on notifications, as far as this browser can. */
function DeviceButtons() {
  const dialog = useRef<HTMLDialogElement>(null);
  const settings = useRef<HTMLDialogElement>(null);
  const state = device.notifications.value;
  const on = state === 'on';
  const label = on ? 'Notification settings' : 'Turn on notifications';

  async function change(action: () => Promise<void>): Promise<boolean> {
    device.busy.value = true;
    const worked = await store.attempt(action);
    device.busy.value = false;
    return worked;
  }

  async function openSettings() {
    if (state === 'install') return dialog.current?.showModal();
    if (on || (await change(device.turnOn))) settings.current?.showModal();
  }

  async function turnOff() {
    if (await change(device.turnOff)) settings.current?.close();
  }

  return (
    <>
      {device.canInstall() && (
        <button
          class="icon-button"
          aria-label="Install app"
          title="Install app"
          onClick={() => device.install() || dialog.current?.showModal()}
        >
          <Icon name="install" />
        </button>
      )}
      {state !== 'unsupported' && (
        <button
          class="icon-button"
          aria-label={label}
          title={label}
          disabled={device.busy.value}
          onClick={openSettings}
        >
          <Icon name={on ? 'bell' : 'bellOff'} />
        </button>
      )}
      <dialog ref={settings} aria-label="Notifications">
        <form method="dialog">
          <h1>Notifications</h1>
          <p>
            This device gets one for every new message while the app is not on screen. The bell on top
            of a channel changes that for the channel, on all your devices.
          </p>
          <label class="choice">
            <input
              type="checkbox"
              checked={device.voiceJoins.value}
              disabled={device.busy.value}
              onChange={(e) => {
                const wanted = e.currentTarget.checked;
                void change(() => device.setVoiceJoins(wanted));
              }}
            />
            Also when someone joins a voice channel
          </label>
          <button class="primary">Done</button>
          <button type="button" class="link" disabled={device.busy.value} onClick={turnOff}>
            Turn off notifications
          </button>
        </form>
      </dialog>
      <dialog ref={dialog} aria-label="Install app">
        <form method="dialog">
          <h1>Add to your Home Screen</h1>
          <p>
            Open the Share menu of your browser and choose “Add to Home Screen”. Then open Open Comms
            from there. You may have to sign in again.
          </p>
          <p>Notifications work only in the app on your Home Screen.</p>
          <button class="primary">OK</button>
        </form>
      </dialog>
    </>
  );
}

/** Stays visible while in a call, whichever channel is open. */
function VoiceBar() {
  const id = voice.channelId.value;
  if (!id) return null;
  const channel = store.channels.value.find((c) => c.id === id);
  const elsewhere =
    channel?.guild_id !== store.guild.value?.id &&
    store.guilds.value.find((g) => g.id === channel?.guild_id);
  // The server ends the call when the WebSocket drops, before the media connection notices.
  const status = connected.value ? voice.status.value : 'reconnecting';
  const labels = { idle: '', connecting: 'Connecting…', connected: 'Connected', reconnecting: 'Reconnecting…' };
  return (
    <div class="voice-bar" role="group" aria-label="Voice controls">
      <button class="voice-status" onClick={() => store.select(id)}>
        <strong class={status}>{labels[status]}</strong>
        <span class="name">
          {channel?.name}
          {elsewhere && ` · ${elsewhere.name}`}
        </span>
      </button>
      <VoiceButtons />
    </div>
  );
}

export function VoiceButtons() {
  const sharing = voice.ownScreen.value !== null;
  const camera = voice.ownCamera.value !== null;
  const muted = voice.muted.value || voice.listenOnly.value;
  return (
    <div class="voice-buttons">
      <button
        class={`icon-button ${muted ? 'off' : ''}`}
        aria-label={voice.listenOnly.value ? 'No microphone' : muted ? 'Unmute' : 'Mute'}
        title={voice.listenOnly.value ? 'No microphone' : muted ? 'Unmute' : 'Mute'}
        disabled={voice.listenOnly.value}
        onClick={() => voice.setMuted(!voice.muted.value)}
      >
        <Icon name={muted ? 'micOff' : 'mic'} />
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
