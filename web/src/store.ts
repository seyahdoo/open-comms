// Everything the screens show, and the actions that change it.

import { batch, computed, effect, signal } from '@preact/signals';
import {
  api,
  ApiError,
  type Channel,
  type Guild,
  type GuildEvent,
  type Later,
  type Level,
  type Me,
  type Message,
  type NewChannel,
  type NewMessage,
  type OwnChannel,
  type Participant,
  type Permission,
  type Person,
  type PostSort,
  type Ringing,
  type Role,
  type SentFile,
  type ServerMsg,
  type Unread,
} from './api';
import * as device from './device';
import * as native from './native';
import { connected, connect, disconnect, send } from './socket';
import * as sound from './sound';
import * as voice from './voice';

/** `undefined` until we know whether there is a session. */
export const me = signal<Me | null | undefined>(undefined);
/** Whether the guilds and channels have been loaded. */
export const loaded = signal(false);
export const guilds = signal<Guild[]>([]);
/** The channels of all guilds, and conversations. */
export const channels = signal<Channel[]>([]);
/** The newest message of a channel, by the ids of both. */
const latest = signal<ReadonlyMap<string, string>>(new Map());
/** Phones and narrow windows, where pages lie on top of each other. The same as in style.css. */
const narrow = matchMedia('(max-width: 720px)');
export const phone = signal(narrow.matches);
/** On phones, whether the list of guilds and channels is showing, and nothing on top of it. */
export const menuOpen = signal(false);
/** On phones, the guild that was chosen in the list, before one of its channels is opened. */
const listed = signal<string | null>(null);
export const selectedId = signal<string | null>(null);
export const selected = computed(() => channels.value.find((c) => c.id === selectedId.value));
/** Whether the inbox is on screen, in place of the selected channel. */
export const inboxOpen = signal(false);
/** On phones, whether the open channel lies on top of the inbox, where it was opened. */
export const fromInbox = signal(false);
/** What going back left on phones: the page on the list, a channel on the inbox, or a post. */
type Left = 'page' | 'channel' | { post: string };
/** What going forward opens again, the next one last. */
export const ahead = signal<readonly Left[]>([]);
/** What is new everywhere, while the inbox is open. */
export const inbox = signal<Unread[] | null>(null);
/** The channel that is on screen. */
export const shownId = computed(() =>
  inboxOpen.value || (phone.value && menuOpen.value) ? null : selectedId.value,
);
/** Whether the conversations are open instead of a guild. There may be none yet. */
export const inDirect = signal(false);
/** The section of a channel. Null also when it has just been deleted. */
export const sectionOf = (guild: Guild, channel: Channel) =>
  guild.sections.find((s) => s.id === channel.section_id) ?? null;

/** The channels of a guild as they are listed: first those without a section. */
export function inOrder(guild: Guild): Channel[] {
  const heading = (c: Channel) => guild.sections.findIndex((s) => s.id === c.section_id);
  return channels.value
    .filter((c) => c.guild_id === guild.id)
    .sort((a, b) => heading(a) - heading(b) || a.place - b.place || (a.id < b.id ? -1 : 1));
}

/** The open guild is the one of the open channel, unless another is listed. Every guild has channels. */
export const guild = computed(() => {
  if (inDirect.value) return undefined;
  const find = (id: string | null | undefined) => guilds.value.find((g) => g.id === id);
  return find(listed.value) ?? find(selected.value?.guild_id);
});
/** The ids of conversations that we closed. They are not listed until something new is written there. */
export const closed = signal<ReadonlySet<string>>(new Set());
/** Conversations outside of guilds that are not closed, those with the newest messages first. */
export const conversations = computed(() =>
  channels.value.filter((c) => c.guild_id === null && !closed.value.has(c.id)).sort(byNews),
);

/** Sorts channels by their newest messages. */
export function byNews(a: Channel, b: Channel): number {
  // Both are ids that start with the time.
  const time = (c: Channel) => latest.value.get(c.id) ?? c.id;
  return time(a) < time(b) ? 1 : -1;
}

/** What a channel is called for us. */
export function titleOf(channel: Channel): string {
  if (channel.name) return channel.name;
  const others = channel.members.filter((m) => m.id !== me.value?.id);
  return others.map((m) => m.name).join(', ') || 'Only you';
}

/** Where a message was written, for lists with messages from several channels. */
export function placeOf(channelId: string): string {
  const channel = channels.value.find((c) => c.id === channelId);
  if (!channel) return '';
  const home = guilds.value.find((g) => g.id === channel.guild_id);
  return home ? `#${channel.name} · ${home.name}` : titleOf(channel);
}

/** Whether we may change a channel and who is in it. The server checks it again. */
export function manages(channel: Channel): boolean {
  if (channel.kind === 'group') return true;
  const home = guilds.value.find((g) => g.id === channel.guild_id);
  if (!home) return false;
  return allows(home, me.value?.id, 'manage_channels');
}

export function roleIn(guild: Guild, member: string | undefined): Role {
  if (guild.owner_id === member) return 'owner';
  return guild.admin_ids.includes(member ?? '') ? 'admin' : 'member';
}

/** Until when someone can only read in a guild, if that is so. */
export function timedOut(guild: Guild | undefined, member: string | undefined): number | undefined {
  if (!guild || roleIn(guild, member) !== 'member') return undefined;
  return guild.timeouts.find((t) => t.user_id === member)?.until;
}

/** Whether someone may do something in a guild. */
export function allows(guild: Guild, member: string | undefined, what: Permission): boolean {
  if (roleIn(guild, member) !== 'member') return true;
  if (timedOut(guild, member)) return false;
  return (
    guild.everyone.includes(what) ||
    guild.groups.some((g) => g.member_ids.includes(member ?? '') && g.permissions.includes(what))
  );
}

export const guildOf = (channel: Channel | undefined): Guild | undefined =>
  guilds.value.find((g) => g.id === channel?.guild_id);

/** What someone is called in a guild. */
export function calledIn(guild: Guild | undefined, person: string, name: string): string {
  return guild?.nicknames.find((n) => n.user_id === person)?.name ?? name;
}

/** The colour of someone's name in a guild, which is that of their first group with one. */
export const colorIn = (guild: Guild | undefined, person: string): string =>
  guild?.groups.find((g) => g.color && g.member_ids.includes(person))?.color ?? '';

/** The same in a channel. */
export const colorAt = (channel: string, person: string) =>
  colorIn(guildOf(channels.value.find((c) => c.id === channel)), person);

/** The class for something with the colour of a group. */
export const tint = (color: string) => (color ? `tint-${color}` : '');

/** What someone is called in a channel. */
export const calledAt = (channel: string, person: string, name: string) =>
  calledIn(guildOf(channels.value.find((c) => c.id === channel)), person, name);

export const authorOf = (message: Message) =>
  calledAt(message.channel_id, message.author_id, message.author_name);

/** The class that gives the name of an author its colour. */
export const tintOf = (message: Message) => tint(colorAt(message.channel_id, message.author_id));

/** The ids of people that we have blocked. */
export const blocked = signal<ReadonlySet<string>>(new Set());

async function loadBlocked() {
  blocked.value = new Set((await api.blocked()).map((p) => p.id));
}

/** The other person in a conversation between two. */
export const partnerIn = (channel: Channel) =>
  channel.kind === 'direct' ? channel.members.find((m) => m.id !== me.value?.id) : undefined;

const hasBlocked = (channel: Channel) => blocked.value.has(partnerIn(channel)?.id ?? '');

export async function setBlocked(person: { id: string; name: string }, on: boolean) {
  const question = `Block ${person.name}? You can no longer write to each other alone, and you get no notifications of what they do. They are not told.`;
  if (on && !confirm(question)) return;
  await attempt(() => api.setBlocked(person.id, on));
}

/** Whether we may react to messages in a channel. */
export const mayReact = (channel: Channel) =>
  !channel.archived && !hasBlocked(channel) && !timedOut(guildOf(channel), me.value?.id);

/**
 * Whether we may do something in a channel. In conversations outside of guilds,
 * everyone may do the usual things. The server checks it again.
 */
export function may(channel: Channel, what: Permission): boolean {
  if (channel.guild_id === null) {
    return what !== 'delete_messages' && !((what === 'write' || what === 'voice') && hasBlocked(channel));
  }
  if (channel.archived && ['write', 'voice', 'pin', 'mention_everyone'].includes(what)) return false;
  const home = guilds.value.find((g) => g.id === channel.guild_id);
  if (!home) return false;
  const own = me.value?.id ?? '';
  const rule = channel.rules.find((r) => r.permission === what);
  if (!rule || roleIn(home, own) !== 'member') return allows(home, own, what);
  if (timedOut(home, own)) return false;
  const { everyone, group_ids: chosen } = rule;
  return everyone || home.groups.some((g) => chosen.includes(g.id) && g.member_ids.includes(own));
}

/** When we last wrote something in slow mode, by channel, in milliseconds. */
const wroteAt = signal<ReadonlyMap<string, number>>(new Map());

/** Whether we have to wait between two messages in a channel. */
export const isSlow = (channel: Channel) =>
  channel.slow_seconds > 0 && !may(channel, 'delete_messages') && !manages(channel);

/** How many seconds are left until we can write again. */
export function slowLeft(channel: Channel): number {
  const wrote = wroteAt.value.get(channel.id);
  if (!wrote || !isSlow(channel)) return 0;
  return Math.max(0, Math.ceil((wrote + channel.slow_seconds * 1000 - Date.now()) / 1000));
}

/** How many messages are new, by channel. Only has the channels with something new. */
export const unread = signal<ReadonlyMap<string, number>>(new Map());
/** How many unread messages are meant for us, by channel. In conversations that is all of them. */
export const pings = signal<ReadonlyMap<string, number>>(new Map());
/** What to be notified of, by channel, where that is not everything. */
const levels = signal<ReadonlyMap<string, Level>>(new Map());

/** Up to where we have read each channel, as the id of a message. */
const lastRead = new Map<string, string>();
/**
 * The newest message that we had read when the open channel had news, to show where those
 * start. Null when there were none.
 */
export const readUntil = signal<string | null>(null);
/** The open channel, after it was marked as unread. It stays so until it is opened again. */
let keptUnread: string | null = null;

export const levelOf = (channel: string): Level => levels.value.get(channel) ?? 'all';

export async function setLevel(channel: string, level: Level) {
  await attempt(() => api.setLevel(channel, level));
}

/** Whether a message is meant for us in particular. */
export function isForUs(message: Message): boolean {
  const own = me.value?.id;
  return (
    message.author_id !== own &&
    !blocked.value.has(message.author_id) &&
    (message.everyone ||
      message.reply_to === own ||
      message.in_groups.includes(own ?? '') ||
      message.mentions.some((m) => m.id === own))
  );
}

/** How a channel looks in a list. */
export function stateOf(channel: Channel): string {
  if (unread.value.has(channel.id)) return 'unread';
  return levelOf(channel.id) === 'none' ? 'muted' : '';
}

function noteNews(message: Message) {
  const { channel_id: id } = message;
  if (levelOf(id) === 'none' || blocked.value.has(message.author_id)) return;
  batch(() => {
    if (id === selectedId.value && document.hidden && !unread.value.has(id)) {
      readUntil.value = lastRead.get(id) ?? null;
    }
    unread.value = new Map(unread.value).set(id, (unread.value.get(id) ?? 0) + 1);
    // A channel that we do not know yet is a conversation that someone just started.
    if (channels.value.find((c) => c.id === id)?.guild_id && !isForUs(message)) return;
    pings.value = new Map(pings.value).set(id, (pings.value.get(id) ?? 0) + 1);
  });
}

function noteRead(id: string) {
  lastRead.set(id, latest.value.get(id) ?? '');
  if (keptUnread === id) keptUnread = null;
  if (!unread.value.has(id)) return;
  batch(() => {
    unread.value = new Map([...unread.value].filter(([c]) => c !== id));
    pings.value = new Map([...pings.value].filter(([c]) => c !== id));
  });
}

/** Top-level messages of the selected channel, oldest first. */
export const messages = signal<Message[]>([]);
export const hasMore = signal(false);
/** In a forum, the post that is open. Its replies are in `threads`. */
export const openPostId = signal<string | null>(null);
/** In a forum, the last post that was loaded. */
let lastPost: Message | undefined;
const POST_SORT = 'post-sort';
const POST_SORTS: PostSort[] = ['active', 'new', 'replies'];
/** The order of posts in all forums, which this device remembers. */
export const postSort = signal<PostSort>(
  POST_SORTS.find((s) => s === localStorage.getItem(POST_SORT)) ?? 'active',
);
/** Only posts with this tag are listed. */
export const postTag = signal<string | null>(null);
/** Whether there are newer messages than the loaded ones, after going back to an old one. */
export const hasNewer = signal(false);
/** A message to scroll to and point out. */
export const target = signal<string | null>(null);
export const loading = signal(false);
/** Reply trees that have been opened, as flat lists by top-level message id. */
export const threads = signal<ReadonlyMap<string, Message[]>>(new Map());

export const rooms = signal<ReadonlyMap<string, Participant[]>>(new Map());
export const speaking = signal<ReadonlySet<number>>(new Set());
/** Who is calling us at the moment. */
export const ringing = signal<Ringing[]>([]);
/** The sound that someone in the call has just played, by session. */
export const played = signal<ReadonlyMap<number, string>>(new Map());

function showPlayed(session: number, soundId: string) {
  const name = guilds.value.flatMap((g) => g.sounds).find((s) => s.id === soundId)?.name;
  if (!name) return;
  played.value = new Map(played.value).set(session, name);
  setTimeout(() => {
    if (played.value.get(session) !== name) return;
    played.value = new Map([...played.value].filter(([s]) => s !== session));
  }, 3000);
}

const stopRinging = (channel: string) =>
  (ringing.value = ringing.value.filter((r) => r.channel_id !== channel));

/** Joins the call in a conversation, or starts one. */
export async function call(channel: Channel) {
  const starts = !rooms.value.get(channel.id)?.length;
  stopRinging(channel.id);
  await voice.call(channel.id, starts);
}

export async function answer(id: string) {
  void select(id);
  stopRinging(id);
  await voice.call(id, false);
}

export function decline(id: string) {
  stopRinging(id);
  send({ type: 'decline_call', channel_id: id });
}

export const later = signal<Later>({ saved: [], scheduled: [] });
/** Everyone we see somewhere, by name. */
export const people = signal<ReadonlyMap<string, Person>>(new Map());
/** Names of those who are writing something, by channel. */
export const typing = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
/** Largest file that can be sent, in bytes. */
export const maxUpload = signal(0);
/** For searching GIFs. Null when that is not set up. */
export const gifKey = signal<string | null>(null);
/** What our guilds have planned, what is next first. */
export const events = signal<GuildEvent[]>([]);

/** What someone is called. We may not know people who have left. */
export function nameOf(id: string): string {
  const known = [...people.value.values()].find((p) => p.id === id);
  return known?.name ?? (id === me.value?.id ? me.value.name : 'Someone who left');
}

export const toast = signal<string | null>(null);
let toastTimer: number | undefined;

export function notify(problem: unknown) {
  toast.value = problem instanceof Error ? problem.message : String(problem);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = null), 6000);
}

/** Runs an action and shows its error, if any. Returns whether it worked. */
export async function attempt(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && me.value) signedOut();
    notify(e);
    return false;
  }
}

/** Notifications open the app at an address that ends in `#channel=ID`. */
const CHANNEL = '#channel=';
/** Links to messages end in `#message=ID`. */
export const MESSAGE = '#message=';
/** The message that the link led to with which the app was opened. */
let linked: string | null = null;

/** The id of the message that an address leads to, if it does. */
export function linkedMessage(address: string): string | null {
  const start = `${location.origin}/${MESSAGE}`;
  return address.startsWith(start) ? address.slice(start.length) : null;
}

/** Shows a message, wherever it is. */
export async function followLink(id: string): Promise<boolean> {
  return attempt(async () => show(await api.message(id)));
}

function takeLink() {
  linked = linkedMessage(location.href);
  if (linked) history.replaceState(history.state, '', location.pathname);
}

// Opening a link in a tab that already shows the app does not reload it.
addEventListener('hashchange', () => {
  takeLink();
  if (!linked || !loaded.value) return;
  void followLink(linked);
  linked = null;
});

export async function start() {
  if (location.hash.startsWith(CHANNEL)) {
    localStorage.setItem('channel', location.hash.slice(CHANNEL.length));
    history.replaceState(history.state, '', location.pathname);
  }
  takeLink();
  const open = (id: string) => {
    if (id !== shownId.value && channels.value.some((c) => c.id === id)) void select(id);
  };
  device.prepare(open);
  const actions = {
    open,
    answer: (id: string) => {
      // Whoever called may have given up in the meantime. Then this shows the conversation.
      if (ringing.value.some((r) => r.channel_id === id)) void answer(id);
      else open(id);
    },
    decline: (id: string) => {
      if (ringing.value.some((r) => r.channel_id === id)) decline(id);
    },
    hangUp: voice.leave,
    talk: voice.talk,
  };
  const currentCall = () => {
    const channel = channels.value.find((c) => c.id === voice.channelId.value);
    // Not before the microphone was asked for, because the app has to know whether it is used.
    if (!channel || voice.status.value === 'idle' || voice.status.value === 'connecting') return null;
    return { name: titleOf(channel), microphone: !voice.listenOnly.value, earpiece: sound.atEar() };
  };
  native.prepare(actions, () => loaded.value && connected.value, currentCall);
  effect(() => {
    const calls = ringing.value.filter((r) => r.channel_id !== voice.channelId.value);
    native.tellDesktop({ type: 'ringing', calls: calls.map((r) => ({ channel: r.channel_id, name: r.name })) });
  });
  effect(() => {
    const count = [...pings.value.values()].reduce((sum, n) => sum + n, 0);
    native.tellDesktop({ type: 'pings', count });
  });
  try {
    signedIn(await api.me());
  } catch (e) {
    me.value = null;
    if (!(e instanceof ApiError && e.status === 401)) notify(e);
  }
}

export function signedIn(user: Me) {
  me.value = user;
  connect(onServerMessage, checkSignedIn);
  void attempt(device.restore);
}

/** False once the session has ended, for example by a password change on another device. */
async function checkSignedIn(): Promise<boolean> {
  try {
    await api.me();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      if (me.value) {
        signedOut();
        notify('You were signed out');
      }
      return false;
    }
  }
  return true; // Any other problem is a matter of trying again.
}

export async function signOut() {
  if (!(await attempt(api.logout))) return;
  signedOut();
  void device.dropSubscription();
}

export function signedOut() {
  voice.leave();
  disconnect();
  batch(() => {
    me.value = null;
    loaded.value = false;
    guilds.value = [];
    channels.value = [];
    latest.value = new Map();
    selectedId.value = null;
    inboxOpen.value = false;
    fromInbox.value = false;
    listed.value = null;
    ahead.value = [];
    inbox.value = null;
    inDirect.value = false;
    menuOpen.value = false;
    unread.value = new Map();
    readUntil.value = null;
    pings.value = new Map();
    levels.value = new Map();
    closed.value = new Set();
    messages.value = [];
    threads.value = new Map();
    rooms.value = new Map();
    speaking.value = new Set();
    ringing.value = [];
    later.value = { saved: [], scheduled: [] };
    events.value = [];
    people.value = new Map();
    typing.value = new Map();
    blocked.value = new Set();
    wroteAt.value = new Map();
  });
}

/** Where to continue the next time that this guild is opened, or the conversations. */
const lastChannel = (guild: string | null) => `channel:${guild ?? 'direct'}`;

function clearMessages() {
  messages.value = [];
  hasMore.value = false;
  hasNewer.value = false;
  openPostId.value = null;
  threads.value = new Map();
}

/**
 * Opens a channel, in whichever guild it is, or a conversation. It starts at the newest
 * message, or at the top-level message with the id `at`.
 */
export async function select(id: string, keepMenu = false, at?: string) {
  batch(() => {
    if (phone.value && (menuOpen.value || inboxOpen.value)) fromInbox.value = !menuOpen.value;
    if (!keepMenu) menuOpen.value = false;
    inboxOpen.value = false;
    listed.value = null;
    ahead.value = [];
    postTag.value = null;
    selectedId.value = id;
    if (selected.value) inDirect.value = selected.value.guild_id === null;
    if (!at) target.value = null;
    readUntil.value = unread.value.has(id) ? (lastRead.get(id) ?? null) : null;
    keptUnread = null;
    clearMessages();
  });
  if (closed.value.has(id)) void reopenChat(id);
  localStorage.setItem('channel', id);
  if (selected.value) localStorage.setItem(lastChannel(selected.value.guild_id), id);
  markRead();
  await loadMessages(at);
}

/** Ids start with the time at which they were made. */
export const timeOf = (id: string) => new Date(parseInt(id.slice(0, 8), 16) * 1000);

/** Opens the channel of a message and points it out there. */
export async function show(message: Pick<Message, 'id' | 'channel_id' | 'root_id'>) {
  const root = message.root_id ?? message.id;
  target.value = message.id;
  if (message.channel_id === shownId.value && messages.value.some((m) => m.id === root)) {
    menuOpen.value = false;
    if (selected.value?.kind === 'forum') return openPost(root);
  } else {
    await select(message.channel_id, false, root);
  }
  if (message.root_id) await openThread(root);
}

/** Goes from old messages back to the newest ones. */
export async function showNewest() {
  target.value = null;
  clearMessages();
  await loadMessages();
}

/** Opens the channel that was open last in a guild. Phones only list its channels. */
export async function selectGuild(id: string) {
  if (phone.value) return showList(id);
  if (id === guild.value?.id && !inboxOpen.value) return;
  const own = guilds.value.filter((g) => g.id === id).flatMap(inOrder);
  await selectOneOf(own, localStorage.getItem(lastChannel(id)));
}

/** Opens the conversations, at the one that was open last. */
export async function selectDirect() {
  if (phone.value) return showList(null);
  if (inDirect.value && !inboxOpen.value) return;
  if (!conversations.value.length) return showNoConversation();
  await selectOneOf(conversations.value, localStorage.getItem(lastChannel(null)));
}

/** On phones, shows the channels of a guild, or the conversations. What was open stays behind it. */
function showList(guild: string | null) {
  batch(() => {
    listed.value = guild;
    inDirect.value = guild === null;
    menuOpen.value = true;
  });
}

/** On phones, goes from a channel or the inbox back to where it was opened. */
export function leavePage() {
  batch(() => {
    ahead.value = [...ahead.value, fromInbox.value && !inboxOpen.value ? 'channel' : 'page'];
    if (fromInbox.value && !inboxOpen.value) inboxOpen.value = true;
    else menuOpen.value = true;
    fromInbox.value = false;
  });
}

/** What going forward would open, if it still exists. */
export function nextPage(): Left | undefined {
  const next = ahead.value.at(-1);
  if (next === undefined) return undefined;
  if (typeof next === 'object') return messages.value.some((m) => m.id === next.post) ? next : undefined;
  return selected.value || (next === 'page' && inboxOpen.value) ? next : undefined;
}

/** On phones, opens again what going back has left. */
export function reopenPage() {
  const next = nextPage();
  if (!next) return;
  batch(() => {
    ahead.value = ahead.value.slice(0, -1);
    if (typeof next === 'object') {
      openPostId.value = next.post;
      return;
    }
    if (next === 'channel') {
      inboxOpen.value = false;
      fromInbox.value = true;
    }
    menuOpen.value = false;
    listed.value = null;
    if (selected.value) inDirect.value = selected.value.guild_id === null;
    const id = shownId.value;
    if (!id) return;
    readUntil.value = unread.value.has(id) ? (lastRead.get(id) ?? null) : null;
    keptUnread = null;
  });
  if (typeof next === 'object') void openThread(next.post);
  markRead();
}

narrow.addEventListener('change', () => {
  batch(() => {
    phone.value = narrow.matches;
    ahead.value = [];
    menuOpen.value = false;
    fromInbox.value = false;
    listed.value = null;
    // Next to the list there is always a channel, and the list is that of its guild.
    if (selected.value) inDirect.value = selected.value.guild_id === null;
  });
  if (!loaded.value) return;
  if (selected.value) markRead();
  else if (!inDirect.value) void selectOneOf(channels.value, null);
});

function showNoConversation() {
  batch(() => {
    inDirect.value = true;
    inboxOpen.value = false;
    selectedId.value = null;
    clearMessages();
  });
}

/** Opens the conversation with one person, or starts one with several. */
export async function openChat(people: string[]) {
  const channel = await api.openChat(people);
  addChannel(channel);
  await select(channel.id);
}

export async function leaveChat(id: string) {
  if (await attempt(() => api.leaveChat(id))) dropChannels(new Set([id]));
}

/** Without messages, the id of the channel stands in for the newest one. */
const newestIn = (id: string) => latest.value.get(id) ?? id;

/** Takes a conversation out of the list, on all our devices. */
export const closeChat = (id: string) => attempt(() => api.closeChat(id, newestIn(id)));

/** Opening a closed conversation brings it back. */
async function reopenChat(id: string) {
  closed.value = without(closed.value, id);
  await attempt(() => api.reopenChat(id));
}

function noteClosed(id: string, last: string) {
  // Something has been written in the meantime.
  if (newestIn(id) > last) return;
  noteRead(id);
  closed.value = new Set(closed.value).add(id);
  if (selected.value?.id !== id) return;
  if (phone.value || !inboxOpen.value) return leaveOpen(selected.value);
  // It is not on screen, so the inbox can stay.
  selectedId.value = null;
  clearMessages();
}

/** What we have read and the server does not know yet: the newest message by channel. */
const justRead = new Map<string, string>();

/** The open channel is on screen, so there is nothing unread in it. */
function markRead() {
  const id = shownId.value;
  if (!id || document.hidden || !unread.value.has(id) || keptUnread === id) return;
  noteRead(id);
  void tellRead(id);
}

/** Reminders whose time has come, and scheduled messages that could not be sent. */
export const waiting = computed(
  () => later.value.saved.filter((s) => s.due).length + later.value.scheduled.filter((s) => s.failed).length,
);

/** Shows what is new in all channels. */
export function openInbox() {
  batch(() => {
    menuOpen.value = false;
    fromInbox.value = false;
    ahead.value = [];
    inboxOpen.value = true;
  });
}

let inboxAsked = 0;

export async function loadInbox() {
  const turn = ++inboxAsked;
  await attempt(async () => {
    const all = await api.unread();
    if (turn === inboxAsked) inbox.value = all;
  });
}

/** Marks a channel as read without opening it. */
export function markChannelRead(id: string) {
  noteRead(id);
  void tellRead(id);
}

/** Makes a message and everything after it unread. */
export async function markUnread(message: Message) {
  justRead.delete(message.channel_id);
  await attempt(() => api.markUnread(message.id));
}

/** Tells the server, once for messages that arrive in quick succession. */
async function tellRead(id: string) {
  const waiting = justRead.has(id);
  // More may arrive before the server is told, which we may not see any more.
  justRead.set(id, latest.value.get(id)!);
  if (waiting) return;
  await new Promise((done) => setTimeout(done, 300));
  const seen = justRead.get(id);
  justRead.delete(id);
  if (!seen) return; // Marked as unread in the meantime.
  // If this fails it shows up as unread next time, which is only a nuisance.
  if (channels.value.some((c) => c.id === id)) await api.markRead(id, seen).catch(() => {});
}

async function selectOneOf(all: Channel[], preferred: string | null) {
  const list = all.filter((c) => !closed.value.has(c.id));
  const channel =
    list.find((c) => c.id === preferred) ??
    list.find((c) => c.kind === 'text' && !c.archived) ??
    list.find((c) => c.kind === 'forum' && !c.archived) ??
    list[0];
  if (channel) await select(channel.id, true);
}

export async function createGuild(name: string) {
  await enter(await api.createGuild(name));
}

export async function joinGuild(invite: string) {
  await enter(await api.joinGuild(invite));
}

async function enter(guild: Guild) {
  await addGuild(guild);
  await selectGuild(guild.id);
}

export async function leaveGuild(id: string) {
  if (await attempt(() => api.leaveGuild(id))) dropGuild(id);
}

async function addGuild(guild: Guild) {
  if (!guilds.value.some((g) => g.id === guild.id)) guilds.value = [...guilds.value, guild];
  await addNewChannels();
}

/** Adds the channels that we do not know yet. */
async function addNewChannels() {
  const missing = (await api.channels()).filter((c) => !channels.value.some((k) => k.id === c.id));
  batch(() => {
    channels.value = [...channels.value, ...missing];
    noteState(missing);
  });
}

function noteState(list: OwnChannel[]) {
  for (const c of list) lastRead.set(c.id, c.read);
  unread.value = new Map([...unread.value, ...list.filter((c) => c.unread).map((c) => [c.id, c.news] as const)]);
  pings.value = new Map([...pings.value, ...list.map((c) => [c.id, c.pings] as const)]);
  const known = new Set(list.map((c) => c.id));
  closed.value = new Set([
    ...[...closed.value].filter((id) => !known.has(id)),
    ...list.filter((c) => c.closed).map((c) => c.id),
  ]);
  levels.value = new Map([...levels.value, ...list.map((c) => [c.id, c.level] as const)]);
  const wrote = (c: OwnChannel) => Date.now() - (c.slow_seconds - c.slow_left) * 1000;
  wroteAt.value = new Map([
    ...wroteAt.value,
    ...list.filter((c) => c.slow_left > 0).map((c) => [c.id, wrote(c)] as const),
  ]);
  latest.value = new Map([
    ...latest.value,
    ...list.flatMap((c) => (c.last_message ? [[c.id, c.last_message] as const] : [])),
  ]);
}

/** Asks the server again how much is new. */
async function recount() {
  const all = await api.channels();
  batch(() => {
    unread.value = new Map();
    // The server may not know yet what we have just read.
    noteState(all.filter((c) => !justRead.has(c.id)));
  });
}

function dropGuild(id: string) {
  const gone = guilds.value.find((g) => g.id === id);
  if (!gone) return;
  const own = channels.value.filter((c) => c.guild_id === id).map((c) => c.id);
  guilds.value = guilds.value.filter((g) => g !== gone);
  dropChannels(new Set(own));
  notify(`You are no longer in ${gone.name}`);
}

function dropChannels(gone: ReadonlySet<string>) {
  const open = selected.value;
  if (gone.has(voice.channelId.value ?? '')) voice.leave();
  batch(() => {
    channels.value = channels.value.filter((c) => !gone.has(c.id));
    unread.value = new Map([...unread.value].filter(([c]) => !gone.has(c)));
    pings.value = new Map([...pings.value].filter(([c]) => !gone.has(c)));
    rooms.value = new Map([...rooms.value].filter(([c]) => !gone.has(c)));
  });
  if (open && gone.has(open.id)) leaveOpen(open);
}

/** Opens something else in place of a channel that is gone or closed. */
function leaveOpen(open: Channel) {
  if (phone.value) return leaveChannel(open);
  if (open.guild_id === null) {
    if (conversations.value.length) void selectOneOf(conversations.value, null);
    else showNoConversation();
    return;
  }
  const nearby = guilds.value.filter((g) => g.id === open.guild_id).flatMap(inOrder);
  void selectOneOf(nearby.length ? nearby : channels.value, null);
}

/** On phones, goes back from a channel that is gone or closed, and opens no other one. */
function leaveChannel({ guild_id }: Channel) {
  batch(() => {
    if (!inboxOpen.value && !menuOpen.value) leavePage();
    fromInbox.value = false;
    if (guild_id && !listed.value) {
      listed.value = guilds.value.find((g) => g.id === guild_id)?.id ?? guilds.value[0]?.id ?? null;
    }
    selectedId.value = null;
    ahead.value = [];
    clearMessages();
  });
}

async function loadMessages(at?: string) {
  const channel = selected.value;
  if (!channel || channel.kind === 'voice') return;
  if (channel.kind === 'forum') return loadPosts(channel.id, at ?? openPostId.value);
  loading.value = true;
  await attempt(async () => {
    const page = await api.messages(channel.id, at ? 'around' : undefined, at);
    if (selectedId.value !== channel.id) return;
    const last = page.messages.at(-1)?.id ?? '';
    batch(() => {
      // Keep what arrived over the socket while the page was loading.
      const since = page.has_newer ? [] : messages.value.filter((m) => m.id > last);
      messages.value = [...page.messages, ...since];
      hasMore.value = page.has_more;
      hasNewer.value = page.has_newer;
    });
  });
  if (selectedId.value === channel.id) loading.value = false;
}

/** The order may change while the posts are on their way. Only the last question counts. */
let postsAsked = 0;

/** Loads the posts of a forum, and opens one of them. */
async function loadPosts(channel: string, open: string | null) {
  const turn = ++postsAsked;
  loading.value = true;
  await attempt(async () => {
    const page = await api.posts(channel, postSort.value, postTag.value);
    // It may be an old one.
    const missing = open && !page.messages.some((m) => m.id === open);
    const post = missing ? await api.message(open).catch(() => null) : null;
    if (selectedId.value !== channel || turn !== postsAsked) return;
    const last = page.messages.reduce((id, m) => (m.id > id ? m.id : id), '');
    batch(() => {
      // Keep what arrived over the socket while the page was loading.
      const since = messages.value.filter((m) => m.id > last);
      messages.value = merge(since, [...page.messages, ...(post ? [post] : [])]);
      hasMore.value = page.has_more;
      lastPost = page.messages.at(-1);
      openPostId.value = messages.value.some((m) => m.id === open) ? open : null;
    });
    if (openPostId.value) await openThread(openPostId.value);
    else if (open) notify('That post does not exist any more');
  });
  if (selectedId.value === channel && turn === postsAsked) loading.value = false;
}

/** Lists the posts of the open forum in another order, or only those with one tag. */
export async function listPosts(sort: PostSort, tag: string | null) {
  batch(() => {
    postSort.value = sort;
    postTag.value = tag;
    clearMessages();
  });
  localStorage.setItem(POST_SORT, sort);
  if (selectedId.value) await loadPosts(selectedId.value, null);
}

export async function openPost(id: string) {
  ahead.value = [];
  openPostId.value = id;
  await openThread(id);
}

/** The post that is open in a forum, if it still exists. */
export const openPostOf = () => messages.value.find((m) => m.id === openPostId.value);

export function closePost() {
  const id = openPostId.value;
  openPostId.value = null;
  if (id && phone.value) ahead.value = [...ahead.value, { post: id }];
  // On phones, it can still be seen while it moves away.
  if (id) setTimeout(() => openPostId.value !== id && closeThread(id), phone.value ? 300 : 0);
}

async function loadOlderPosts(channel: string) {
  if (loading.value) return;
  const turn = ++postsAsked;
  loading.value = true;
  await attempt(async () => {
    const page = await api.posts(channel, postSort.value, postTag.value, lastPost);
    if (selectedId.value !== channel || turn !== postsAsked) return;
    batch(() => {
      messages.value = merge(messages.value, page.messages);
      hasMore.value = page.has_more;
      lastPost = page.messages.at(-1) ?? lastPost;
    });
  });
  if (selectedId.value === channel && turn === postsAsked) loading.value = false;
}

export async function loadOlder() {
  if (selected.value?.kind === 'forum') return loadOlderPosts(selected.value.id);
  const channel = selectedId.value;
  const first = messages.value[0];
  if (!channel || !first || loading.value) return;
  loading.value = true;
  await attempt(async () => {
    const page = await api.messages(channel, 'before', first.id);
    if (selectedId.value !== channel) return;
    batch(() => {
      messages.value = [...page.messages, ...messages.value];
      hasMore.value = page.has_more;
    });
  });
  if (selectedId.value === channel) loading.value = false;
}

export async function loadNewer() {
  const channel = selectedId.value;
  const last = messages.value.at(-1);
  if (!channel || !last || loading.value) return;
  loading.value = true;
  await attempt(async () => {
    const page = await api.messages(channel, 'after', last.id);
    if (selectedId.value !== channel) return;
    batch(() => {
      messages.value = merge(messages.value, page.messages);
      hasNewer.value = page.has_newer;
    });
  });
  if (selectedId.value === channel) loading.value = false;
}

export async function openThread(root: string) {
  await attempt(async () => {
    const replies = await api.replies(root);
    setThread(root, merge(threads.value.get(root) ?? [], replies));
  });
}

export function closeThread(root: string) {
  const next = new Map(threads.value);
  next.delete(root);
  threads.value = next;
}

export async function post(
  channel: string,
  body: string,
  files: SentFile[],
  parent?: Message,
): Promise<boolean> {
  return postMessage(channel, {
    body,
    files: files.map((f) => f.id),
    spoilers: files.filter((f) => f.spoiler).map((f) => f.id),
    parent_id: parent?.id,
  });
}

/** Writes a message, which may be more than text, and shows it. */
export async function postMessage(channel: string, input: NewMessage): Promise<boolean> {
  return attempt(async () => {
    toldTyping.at = 0; // For the others, sending ends the writing.
    const message = await api.post(channel, input);
    const root = message.root_id;
    if (!root) {
      if (hasNewer.value) return showNewest();
      addMessage(message);
      if (message.title !== null && selectedId.value === channel) await openPost(message.id);
      return;
    }
    // Show a reply right away, together with the rest of its thread.
    if (threads.value.has(root)) addReply(root, message);
    else await openThread(root);
  });
}

export async function edit(message: Message, body: string, title?: string): Promise<boolean> {
  return attempt(() => api.edit(message.id, body, title));
}

export async function remove(message: Message) {
  await attempt(() => api.remove(message.id));
}

export async function removePreviews(message: Message) {
  await attempt(() => api.removePreviews(message.id));
}

export async function togglePin(message: Message) {
  await attempt(() => api.pin(message.id, !message.pinned));
}

export async function toggleReaction(message: Message, emoji: string) {
  const mine = message.reactions.some(
    (r) => r.emoji === emoji && r.user_ids.includes(me.value?.id ?? ''),
  );
  await attempt(() => api.react(message.id, emoji, !mine));
}

/** Adds a channel and opens it. */
export async function createChannel(input: NewChannel) {
  const channel = await api.createChannel(input);
  addChannel(channel);
  await select(channel.id);
}

/** Adds a channel, or shows how it has changed. */
function addChannel(channel: Channel) {
  channels.value = channels.value.some((c) => c.id === channel.id)
    ? channels.value.map((c) => (c.id === channel.id ? channel : c))
    : [...channels.value, channel];
}

function addMessage(message: Message) {
  // Between old messages and a new one there would be a gap.
  if (message.channel_id !== selectedId.value || hasNewer.value) return;
  messages.value = merge(messages.value, [message]);
}

function addReply(root: string, reply: Message) {
  const thread = threads.value.get(root);
  if (thread) setThread(root, merge(thread, [reply]));
}

function setThread(root: string, replies: Message[]) {
  threads.value = new Map(threads.value).set(root, replies);
}

/** Combines two lists; where both have a message, the one in `b` counts. Ids sort by creation time. */
function merge(a: Message[], b: Message[]): Message[] {
  const byId = new Map([...a, ...b].map((m) => [m.id, m]));
  return [...byId.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
}

function without<T>(set: ReadonlySet<T>, item: T): ReadonlySet<T> {
  if (!set.has(item)) return set;
  const next = new Set(set);
  next.delete(item);
  return next;
}

function patch(list: Message[], id: string, change: Partial<Message>): Message[] {
  return list.map((m) => (m.id === id ? { ...m, ...change } : m));
}

/** The server sends this device no notifications while the app is on screen. */
function reportVisible() {
  send({ type: 'visible', visible: !document.hidden });
}
document.addEventListener('visibilitychange', () => {
  reportVisible();
  markRead();
});

/** Answers can overtake each other. Only the one to the last question counts. */
let laterAsked = 0;

export async function loadLater() {
  const turn = ++laterAsked;
  await attempt(async () => {
    const all = await api.later();
    if (turn === laterAsked) later.value = all;
  });
}

export const saveForLater = (id: string, remindAt: Date | null) => attempt(() => api.save(id, remindAt));
export const unsave = (id: string) => attempt(() => api.unsave(id));
export const schedule = (channel: string, body: string, at: Date) =>
  attempt(() => api.schedule(channel, body, at));
export const reschedule = (id: string, at: Date) => attempt(() => api.reschedule(id, at));
export const unschedule = (id: string) => attempt(() => api.unschedule(id));

let eventsAsked = 0;

export async function loadEvents() {
  const turn = ++eventsAsked;
  await attempt(async () => {
    const all = await api.events();
    if (turn === eventsAsked) events.value = all;
  });
}

/** A reply came to a post that is not loaded, which moves to the top with it. */
async function addRevived(post: string) {
  if (selected.value?.kind !== 'forum' || messages.value.some((m) => m.id === post)) return;
  const found = await api.message(post).catch(() => null);
  if (found) addMessage(found);
}

/** Changes that arrive while the list is on its way, which may be older than them. */
let news: Person[] | null = null;

async function loadPeople() {
  news = [];
  const all = await api.profiles();
  people.value = new Map([...all, ...(news ?? [])].map((p) => [p.name, p]));
  news = null;
}

const TYPING_EVERY = 3000;
let toldTyping = { channel: '', at: 0 };

/** Tells the others that we are writing, for as long as this is called. */
export function tellTyping(channel: string) {
  const now = Date.now();
  if (toldTyping.channel === channel && now - toldTyping.at < TYPING_EVERY) return;
  if (send({ type: 'typing', channel_id: channel })) toldTyping = { channel, at: now };
}

const typingTimers = new Map<string, number>();

function setTyping(channel: string, name: string, is: boolean) {
  const key = `${channel} ${name}`;
  clearTimeout(typingTimers.get(key));
  typingTimers.delete(key);
  // Somewhat longer than the time between two reports.
  if (is) typingTimers.set(key, window.setTimeout(setTyping, 5000, channel, name, false));
  const names = typing.value.get(channel);
  if (is === !!names?.has(name)) return;
  const next = new Set(names);
  if (is) next.add(name);
  else next.delete(name);
  typing.value = new Map(typing.value).set(channel, next);
}

function onServerMessage(msg: ServerMsg) {
  switch (msg.type) {
    case 'hello':
      batch(() => {
        rooms.value = new Map(msg.voice.map((r) => [r.channel_id, r.participants]));
        speaking.value = new Set();
        ringing.value = msg.ringing;
        maxUpload.value = msg.max_upload;
        gifKey.value = msg.gif_key;
      });
      reportVisible();
      void resync();
      voice.onConnected(msg.session);
      break;
    case 'guild_joined':
      rooms.value = new Map([
        ...rooms.value,
        ...msg.voice.map((r) => [r.channel_id, r.participants] as const),
      ]);
      void attempt(() => addGuild(msg.guild));
      void loadEvents();
      void attempt(loadPeople);
      break;
    case 'later_changed':
      if (msg.reminder) notify(msg.reminder);
      void loadLater();
      break;
    case 'events_changed':
      void loadEvents();
      break;
    case 'blocks_changed':
      void attempt(async () => {
        await loadBlocked();
        // What they wrote is no longer news, or is again.
        await recount();
        leaveForbiddenCall();
      });
      break;
    case 'person_changed':
      news?.push(msg.person);
      people.value = new Map(people.value).set(msg.person.name, msg.person);
      break;
    case 'typing': {
      if (msg.user_id === me.value?.id || blocked.value.has(msg.user_id)) break;
      const who = [...people.value.values()].find((p) => p.id === msg.user_id);
      if (who) setTyping(msg.channel_id, who.name, true);
      break;
    }
    case 'guild_left':
      dropGuild(msg.guild_id);
      break;
    case 'guild_changed':
      guilds.value = guilds.value.map((g) => (g.id === msg.guild.id ? msg.guild : g));
      leaveForbiddenCall();
      break;
    case 'channel_created':
    case 'channel_changed':
      addChannel(msg.channel);
      leaveForbiddenCall();
      // Events in a channel are only for those who see it.
      if (msg.channel.kind === 'voice') void loadEvents();
      if (msg.channel.members.some((m) => !people.value.has(m.name))) void attempt(loadPeople);
      break;
    case 'channel_read':
      if ((latest.value.get(msg.channel_id) ?? '') <= msg.message_id) noteRead(msg.channel_id);
      break;
    case 'channel_unread':
      justRead.delete(msg.channel_id);
      lastRead.set(msg.channel_id, msg.message_id);
      if (msg.channel_id === selectedId.value) {
        keptUnread = msg.channel_id;
        readUntil.value = msg.message_id;
      }
      if (levelOf(msg.channel_id) === 'none') break;
      batch(() => {
        unread.value = new Map(unread.value).set(msg.channel_id, msg.news);
        pings.value = new Map(pings.value).set(msg.channel_id, msg.pings);
      });
      break;
    case 'conversation_closed':
      noteClosed(msg.channel_id, msg.message_id);
      break;
    case 'conversation_reopened':
      closed.value = without(closed.value, msg.channel_id);
      break;
    case 'channel_level':
      levels.value = new Map(levels.value).set(msg.channel_id, msg.level);
      if (msg.level === 'none') noteRead(msg.channel_id);
      break;
    case 'channel_deleted':
      if (events.value.some((e) => e.channel_id === msg.channel_id)) void loadEvents();
      dropChannels(new Set([msg.channel_id]));
      break;
    case 'message_created': {
      const { message } = msg;
      setTyping(message.channel_id, message.author_name, false);
      if (message.root_id) {
        messages.value = patch(messages.value, message.root_id, {
          reply_count: msg.root_reply_count ?? 0,
          // Only posts in forums have it.
          ...(selected.value?.kind === 'forum' && { active: message.id }),
        });
        if (message.channel_id === selectedId.value) void addRevived(message.root_id);
        addReply(message.root_id, message);
      } else {
        addMessage(message);
      }
      latest.value = new Map(latest.value).set(message.channel_id, message.id);
      closed.value = without(closed.value, message.channel_id);
      // Somebody wrote to us for the first time.
      if (!channels.value.some((c) => c.id === message.channel_id)) void attempt(addNewChannels);
      if (message.author_id !== me.value?.id) {
        noteNews(message);
        markRead();
      } else {
        wroteAt.value = new Map(wroteAt.value).set(message.channel_id, Date.now());
        // Whoever answers has read what was there.
        noteRead(message.channel_id);
        if (message.channel_id === selectedId.value) readUntil.value = null;
      }
      break;
    }
    case 'message_changed': {
      const { message } = msg;
      const root = message.root_id;
      updateInbox(message);
      if (message.deleted) forgetNews(message);
      if (!root) {
        messages.value = patch(messages.value, message.id, message);
        break;
      }
      const thread = threads.value.get(root);
      if (thread) setThread(root, patch(thread, message.id, message));
      if (msg.root_reply_count !== null) {
        messages.value = patch(messages.value, root, { reply_count: msg.root_reply_count });
      }
      break;
    }
    case 'reactions_changed': {
      const change = { reactions: msg.reactions };
      if (!msg.root_id) {
        messages.value = patch(messages.value, msg.message_id, change);
      } else {
        const thread = threads.value.get(msg.root_id);
        if (thread) setThread(msg.root_id, patch(thread, msg.message_id, change));
      }
      break;
    }
    case 'voice_state': {
      const next = new Map(rooms.value);
      if (msg.participants.length) next.set(msg.channel_id, msg.participants);
      else next.delete(msg.channel_id);
      rooms.value = next;
      if (
        msg.channel_id === voice.channelId.value &&
        msg.participants.some((p) => p.user_id !== me.value?.id)
      ) {
        voice.answered();
      }
      break;
    }
    case 'notification':
      native.tellDesktop({ type: 'notify', title: msg.title, body: msg.body, channel: msg.channel_id, tag: msg.tag });
      break;
    case 'ringing':
      stopRinging(msg.channel_id);
      ringing.value = [...ringing.value, { channel_id: msg.channel_id, name: msg.name }];
      break;
    case 'ringing_ended':
      stopRinging(msg.channel_id);
      break;
    case 'call_declined':
      if (msg.channel_id !== voice.channelId.value) break;
      if (voice.outgoing.value) voice.outgoing.value = 'unanswered';
      notify(`${msg.name} declined the call`);
      break;
    case 'sound_played':
      showPlayed(msg.session, msg.sound_id);
      void sound.playClip(msg.sound_id, voice.volumeOf(voice.SOUNDS));
      break;
    case 'voice_speaking':
      speaking.value = msg.speaking
        ? new Set(speaking.value).add(msg.session)
        : without(speaking.value, msg.session);
      break;
    default:
      voice.onSignal(msg);
  }
}

/** A message that was deleted is no longer new. */
function forgetNews({ id, channel_id: channel, author_id: author }: Message) {
  const count = unread.value.get(channel);
  if (count === undefined || id <= (lastRead.get(channel) ?? '') || blocked.value.has(author)) return;
  if (count === 1) return noteRead(channel);
  unread.value = new Map(unread.value).set(channel, count - 1);
  // What is left of a deleted message does not say whether it was meant for us.
  if (pings.value.get(channel)) void attempt(recount);
}

/** Shows a change of a message that is in the inbox, or takes it out when it was deleted. */
function updateInbox(message: Message) {
  if (!inbox.value?.some((u) => u.messages.some((m) => m.id === message.id))) return;
  inbox.value = inbox.value.map((u) => {
    const changed = patch(u.messages, message.id, message);
    return { ...u, messages: changed.filter((m) => !m.deleted) };
  });
}

/** The server has already ended our part in a call that we may no longer be in. */
function leaveForbiddenCall() {
  const channel = channels.value.find((c) => c.id === voice.channelId.value);
  if (!channel || may(channel, 'voice')) return;
  voice.leave();
  notify(
    timedOut(guildOf(channel), me.value?.id)
      ? 'You left the call because you are timed out'
      : channel.archived
      ? `The call ended because ${channel.name} was archived`
      : `You are no longer allowed to join calls ${channel.guild_id ? `in ${channel.name}` : `with ${titleOf(channel)}`}`,
  );
}

/** Loads the current state, both at the start and after a lost connection. */
async function resync() {
  void attempt(loadPeople);
  void loadLater();
  void loadEvents();
  const worked = await attempt(async () => {
    await loadBlocked();
    const [allGuilds, allChannels] = await Promise.all([api.guilds(), api.channels()]);
    batch(() => {
      guilds.value = allGuilds;
      channels.value = allChannels;
      unread.value = new Map();
      pings.value = new Map();
      noteState(allChannels);
      loaded.value = true;
    });
  });
  if (!worked) return;
  // Left the guild on another device in the meantime.
  const call = voice.channelId.value;
  if (call && !channels.value.some((c) => c.id === call)) voice.leave();
  leaveForbiddenCall();
  // Closed on another device in the meantime.
  if (selected.value && closed.value.has(selected.value.id)) leaveOpen(selected.value);
  else if (selected.value) {
    markRead();
    if (!hasNewer.value) await loadMessages();
    await Promise.all([...threads.value.keys()].map(openThread));
  } else if (!inDirect.value && !listed.value) {
    const message = linked;
    linked = null;
    if (message && (await followLink(message))) return;
    await selectOneOf(channels.value, localStorage.getItem('channel'));
  }
}
