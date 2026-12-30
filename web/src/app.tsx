import { useSignal } from '@preact/signals';
import { Fragment } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Participant } from './api';
import { ChannelIcon, ChannelSettings, PinnedMessages, Topic } from './channel';
import * as device from './device';
import { Conversations, NewChat, NoConversation } from './direct';
import { ForwardDialog } from './forward';
import { codeIn, GuildHeader, GuildRail, Invite, invitedWith, NoGuild } from './guilds';
import { Icon } from './icons';
import { TimeDialog } from './later';
import { NotificationChoice, PingCount } from './mention';
import { Avatar, PictureChoice } from './profile';
import { SearchButton } from './search';
import { connected } from './socket';
import * as sound from './sound';
import { QuietChoice, StatusChoice, StatusSigns } from './status';
import * as store from './store';
import { TextChannel } from './text';
import * as voice from './voice';
import { VoiceChannel } from './voice-view';

export function App() {
  const user = store.me.value;
  return (
    <>
      {user === undefined ? null : user ? <Main /> : <SignIn />}
      {store.toast.value && (
        <div class="toast" role="alert" onClick={() => (store.toast.value = null)}>
          {store.toast.value}
        </div>
      )}
    </>
  );
}

function SignIn() {
  const invite = useSignal(invitedWith());
  const creating = useSignal(invite.value !== '');
  const busy = useSignal(false);
  const error = useSignal('');

  // Opening an invite link in a tab that already shows the app does not reload it.
  useEffect(() => {
    const onHashChange = () => {
      if (!invitedWith()) return;
      invite.value = invitedWith();
      creating.value = true;
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const form = new FormData(e.currentTarget as HTMLFormElement);
    const name = String(form.get('name'));
    const password = String(form.get('password'));
    busy.value = true;
    error.value = '';
    try {
      if (creating.value) {
        const user = await api.register(name, password, codeIn(String(form.get('invite'))));
        // With an existing account the invite stays, to join the guild after signing in.
        history.replaceState(null, '', location.pathname);
        store.signedIn(user);
      } else {
        store.signedIn(await api.login(name, password));
      }
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }

  return (
    <main class="sign-in">
      <form onSubmit={submit}>
        <img src="/icon.svg" alt="" width="44" height="44" />
        <h1>{creating.value ? 'Create your account' : 'Sign in to Open Comms'}</h1>
        {creating.value && (
          <label>
            Invite
            <input
              name="invite"
              autocomplete="off"
              value={invite.value}
              onInput={(e) => (invite.value = e.currentTarget.value)}
              required
            />
            <small>The link or code you were sent</small>
          </label>
        )}
        <label>
          Name
          <input name="name" autocomplete="username" autocapitalize="none" required autofocus />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autocomplete={creating.value ? 'new-password' : 'current-password'}
            minLength={creating.value ? 8 : undefined}
            required
          />
          {creating.value && <small>At least 8 characters</small>}
        </label>
        {error.value && (
          <p class="error" role="alert">
            {error.value}
          </p>
        )}
        <button class="primary" disabled={busy.value}>
          {creating.value ? 'Create account' : 'Sign in'}
        </button>
        <button
          type="button"
          class="link"
          onClick={() => {
            creating.value = !creating.value;
            error.value = '';
          }}
        >
          {creating.value ? 'I already have an account' : 'I have an invite'}
        </button>
      </form>
    </main>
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
        {channel && channel.kind !== 'voice' && <TextChannel key={channel.id} channel={channel} />}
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
          {guild && (
            <Fragment key={guild.id}>
              <ChannelList guild={guild.id} kind="text" title="Text" />
              <ChannelList guild={guild.id} kind="voice" title="Voice" />
            </Fragment>
          )}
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

function Account() {
  const dialog = useRef<HTMLDialogElement>(null);
  const error = useSignal('');
  const open = useSignal(false);
  const { name } = store.me.value!;

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    error.value = '';
    try {
      await api.changePassword(String(data.get('current')), String(data.get('new')));
    } catch (e) {
      error.value = (e as Error).message;
      return;
    }
    form.reset();
    dialog.current?.close();
    store.notify('Password changed. Your other devices are signed out.');
  }

  return (
    <>
      <button
        class="account-button"
        aria-label={`Account: ${name}`}
        title="Picture, status and password"
        onClick={() => {
          open.value = true;
          dialog.current?.showModal();
        }}
      >
        <Avatar name={name} />
        <span class="account-name">
          <span class="name">{name}</span>
          <StatusSigns name={name} />
        </span>
      </button>
      <dialog ref={dialog} aria-label="Account" onClose={() => (open.value = false)}>
        <div class="forms">
          <PictureChoice />
          <StatusChoice />
          {open.value && <QuietChoice />}
          <form onSubmit={submit}>
            <h2>Change password</h2>
            <label>
              Current password
              <input name="current" type="password" autocomplete="current-password" required />
            </label>
            <label>
              New password
              <input name="new" type="password" autocomplete="new-password" minLength={8} required />
              <small>At least 8 characters</small>
            </label>
            {error.value && (
              <p class="error" role="alert">
                {error.value}
              </p>
            )}
            <button class="primary">Change password</button>
          </form>
          <button class="link" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}

function ChannelList(props: { guild: string; kind: 'text' | 'voice'; title: string }) {
  const { guild, kind, title } = props;
  const adding = useSignal(false);
  const home = store.guild.value;
  const manages = !!home && store.allows(home, store.me.value?.id, 'manage_channels');

  async function add(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    if (await store.createChannel(guild, String(data.get('name')), kind)) {
      adding.value = false;
    }
  }

  return (
    <section>
      <h2>
        {title}
        {manages && (
          <button
            class="icon-button"
            aria-label={`Add ${kind} channel`}
            aria-expanded={adding.value}
            onClick={() => (adding.value = !adding.value)}
          >
            <Icon name="plus" />
          </button>
        )}
      </h2>
      {manages && adding.value && (
        <form class="add-channel" onSubmit={add}>
          <input
            name="name"
            aria-label="Channel name"
            placeholder="Channel name"
            maxLength={40}
            required
            ref={(el) => el?.focus()}
            onKeyDown={(e) => e.key === 'Escape' && (adding.value = false)}
          />
          <button class="primary">Add</button>
        </form>
      )}
      <ul>
        {store.channels.value
          .filter((c) => c.guild_id === guild && c.kind === kind)
          .map((c) => (
            <li key={c.id}>
              <button
                class={`channel ${store.stateOf(c)}`}
                aria-current={c.id === store.selectedId.value ? 'page' : undefined}
                onClick={() => store.select(c.id)}
              >
                <ChannelIcon channel={c} />
                <span class="name">{c.name}</span>
                {c.private && kind === 'voice' && <Icon name="lock" />}
                <PingCount count={store.pings.value.get(c.id) ?? 0} />
              </button>
              {kind === 'voice' && <Occupants people={store.rooms.value.get(c.id) ?? []} />}
            </li>
          ))}
      </ul>
    </section>
  );
}

function Occupants({ people }: { people: Participant[] }) {
  if (!people.length) return null;
  return (
    <ul class="occupants">
      {people.map((p) => (
        <li key={p.session}>
          <Avatar name={p.name} speaking={store.speaking.value.has(p.session)} />
          <span class="name">{p.name}</span>
          {p.camera && <Icon name="camera" />}
          {p.sharing && <Icon name="screen" />}
          {p.muted && <Icon name="micOff" />}
        </li>
      ))}
    </ul>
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
