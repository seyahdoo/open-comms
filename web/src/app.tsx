import { useSignal } from '@preact/signals';
import { type ComponentChildren, Fragment } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { Account } from './account';
import { BlockButton } from './block';
import { ChannelIcon, ChannelSettings, PinnedMessages, Topic } from './channel';
import { CallButton, CallPanel, IncomingCalls } from './call';
import * as device from './device';
import { Conversations, NewChat, NoConversation } from './direct';
import { Dragged } from './drag';
import { ForumChannel } from './forum';
import { ForwardDialog } from './forward';
import { GuildHeader, GuildRail, Invite, NoGuild } from './guilds';
import { Icon } from './icons';
import { Inbox } from './inbox';
import { JumpButton, JumpDialog } from './jump';
import { TimeDialog } from './later';
import { NotificationChoice } from './mention';
import { goBack, useArrival, useLayer, useSlideIn } from './nav';
import { PersonDialog } from './person';
import { SearchButton } from './search';
import { ResetPassword, resetCode, SignIn } from './sign-in';
import { connected } from './socket';
import { GuildChannels } from './sections';
import { StatusSigns } from './status';
import * as store from './store';
import { TextChannel } from './text';
import * as voice from './voice';
import { VoiceButtons } from './voice-buttons';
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
  const { menuOpen, phone } = store;
  const inbox = store.inboxOpen.value;
  return (
    <div class={`layout ${menuOpen.value ? 'menu-open' : ''}`}>
      <Sidebar />
      <IncomingCalls />
      <JumpDialog />
      <PersonDialog />
      <Dragged />
      {(inbox || store.fromInbox.value) && <InboxPage />}
      {(!inbox || phone.value) && <ChannelPage />}
    </div>
  );
}

/** The top of a page. On phones it has a button that goes back, which says where that is. */
function PageHeader({ back, title, children }: { back: string; title: ComponentChildren; children: ComponentChildren }) {
  return (
    <header>
      <button class="icon-button menu-button" aria-label={back} title={back} onClick={goBack}>
        <Icon name="chevron" />
      </button>
      {title}
      {!connected.value && <span class="offline">Reconnecting…</span>}
      {store.loaded.value && <SearchButton />}
      {children}
    </header>
  );
}

function InboxPage() {
  const page = useSlideIn<HTMLElement>();
  const place = store.menuOpen.value ? 'off' : store.inboxOpen.value ? '' : 'under';
  return (
    <main ref={page} class={`content inbox-page ${place}`}>
      <PageHeader
        back="Channels"
        title={
          <>
            <Icon name="inbox" />
            <h1>Inbox</h1>
          </>
        }
      >
        {null}
      </PageHeader>
      <Inbox />
    </main>
  );
}

function ChannelPage() {
  const channel = store.selected.value;
  const away = store.phone.value && (store.menuOpen.value || store.inboxOpen.value);
  const page = useArrival(channel?.id, !away);
  const back = store.openPostOf() ? 'All posts' : store.fromInbox.value ? 'Inbox' : 'Channels';
  return (
    <main ref={page} class={`content channel-page ${away ? 'off' : ''}`}>
      <PageHeader
        back={back}
        title={
          <>
            {channel && <ChannelIcon channel={channel} />}
            <h1>{channel && store.titleOf(channel)}</h1>
            {channel?.kind === 'direct' && <StatusSigns name={store.titleOf(channel)} text />}
          </>
        }
      >
        {channel && (
          <Fragment key={channel.id}>
            <CallButton channel={channel} />
            <MoreActions>
              {channel.kind !== 'voice' && <NotificationChoice channel={channel} />}
              {channel.kind !== 'voice' && <PinnedMessages channel={channel} />}
              <BlockButton channel={channel} />
              <ChannelSettings channel={channel} />
            </MoreActions>
          </Fragment>
        )}
      </PageHeader>
      {channel && <Topic key={channel.id} channel={channel} />}
      {store.loaded.value && !channel && store.inDirect.value && <NoConversation />}
      {store.loaded.value && !channel && !store.guilds.value.length && !store.inDirect.value && <NoGuild />}
      {channel?.kind === 'voice' && <VoiceChannel key={channel.id} channel={channel} />}
      {channel && channel.guild_id === null && <CallPanel key={`call ${channel.id}`} channel={channel} />}
      {channel?.kind === 'forum' && <ForumChannel key={channel.id} channel={channel} />}
      {channel && channel.kind !== 'voice' && channel.kind !== 'forum' && (
        <TextChannel key={channel.id} channel={channel} />
      )}
    </main>
  );
}

/** On phones these are behind one button. Hidden and not left out, because their windows are inside. */
function MoreActions({ children }: { children: ComponentChildren }) {
  const open = useSignal(false);
  const all = useRef<HTMLDivElement>(null);
  useLayer(open.value, () => (open.value = false));
  useEffect(() => {
    if (!open.value) return;
    const onClick = (e: MouseEvent) => {
      if (!all.current!.contains(e.target as Node)) open.value = false;
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [open.value]);
  return (
    <div ref={all} class={`more-actions ${open.value ? 'open' : ''}`}>
      <button
        class="icon-button"
        aria-label="More about this channel"
        aria-expanded={open.value}
        onClick={() => (open.value = !open.value)}
      >
        <Icon name="more" />
      </button>
      <div>{children}</div>
    </div>
  );
}

function Sidebar() {
  const guild = store.guild.value;
  const direct = store.inDirect.value;
  return (
    <div class={`sidebar ${store.phone.value && !store.menuOpen.value ? 'under' : ''}`}>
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
          {store.loaded.value && <JumpButton />}
          {direct && <Conversations />}
          {direct && store.phone.value && !store.conversations.value.length && <NoConversation />}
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
          {channel && store.titleOf(channel)}
          {elsewhere && ` · ${elsewhere.name}`}
        </span>
      </button>
      <VoiceButtons />
    </div>
  );
}
