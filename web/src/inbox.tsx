// One page with everything that waits for us: what is new, what was meant for us, what we saved,
// and reminders.

import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { api, type Message, type Unread } from './api';
import { FoundMessages } from './found';
import { Icon, type IconName } from './icons';
import { Reminders, SavedMessages, savedOnly, timed } from './later';
import { PingCount } from './mention';
import * as store from './store';

type Kind = 'unread' | 'mentions' | 'saved' | 'reminders';
const KINDS: { kind: Kind; name: string; icon: IconName }[] = [
  { kind: 'unread', name: 'Unread', icon: 'inbox' },
  { kind: 'mentions', name: 'Mentions', icon: 'at' },
  { kind: 'saved', name: 'Saved', icon: 'bookmark' },
  { kind: 'reminders', name: 'Reminders', icon: 'clock' },
];

const sum = (numbers: Iterable<number>) => [...numbers].reduce((a, b) => a + b, 0);
const unreadCount = () => sum(store.unread.value.values());

/** In conversations everything is meant for us, so only guilds count here. */
const mentionCount = () =>
  sum(store.channels.value.map((c) => (c.guild_id ? (store.pings.value.get(c.id) ?? 0) : 0)));

/** In the list of guilds. */
export function InboxButton() {
  return (
    <button
      class="guild direct"
      aria-label="Inbox"
      title="Inbox: unread, mentions, saved messages and reminders"
      aria-current={store.inboxOpen.value && !(store.phone.value && store.menuOpen.value) ? 'true' : undefined}
      onClick={store.openInbox}
    >
      <Icon name="inbox" />
      <Count count={unreadCount() + store.waiting.value} />
    </button>
  );
}

function Count({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span class="news" aria-hidden="true">
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function Inbox() {
  const kind = useSignal<Kind>('unread');
  // Messages may have been changed since.
  useEffect(() => void store.loadLater(), []);

  const { count, what } = {
    unread: () => ({ count: unreadCount(), what: 'unread' }),
    mentions: () => ({ count: mentionCount(), what: 'new mentions' }),
    saved: () => ({ count: savedOnly().length, what: 'saved' }),
    reminders: () => ({ count: timed().length, what: 'reminders' }),
  }[kind.value]();
  /** What waits behind the buttons. Saved messages are in no hurry. */
  const news = { unread: unreadCount(), mentions: mentionCount(), saved: 0, reminders: store.waiting.value };
  const shown = count > 999 ? '999+' : String(count);

  return (
    <div class="inbox">
      <div class="kinds" role="group" aria-label="What to show">
        {KINDS.map(({ kind: k, name, icon }) => (
          <button key={k} aria-label={name} title={name} aria-pressed={k === kind.value} onClick={() => (kind.value = k)}>
            <Icon name={icon} />
            {k !== kind.value && <Count count={news[k]} />}
          </button>
        ))}
      </div>
      <div class="total" role="status">
        <span class="giant" style={{ '--length': shown.length }}>
          {shown}
        </span>{' '}
        {what}
      </div>
      <div class="listed">
        {kind.value === 'unread' && <UnreadChannels />}
        {kind.value === 'mentions' && <Mentions />}
        {kind.value === 'saved' && <SavedMessages />}
        {kind.value === 'reminders' && <Reminders />}
      </div>
    </div>
  );
}

function UnreadChannels() {
  // Both change with every message that is new to us.
  useEffect(() => {
    const timer = setTimeout(() => void store.loadInbox(), store.inbox.value ? 300 : 0);
    return () => clearTimeout(timer);
  }, [store.unread.value, store.pings.value]);

  // What was read since the list was loaded goes away at once.
  const shown = store.inbox.value?.filter((u) => store.unread.value.has(u.channel_id));
  if (!shown) return null;
  if (!shown.length) return <p>You have read everything.</p>;
  return (
    <>
      {shown.map((u) => (
        <UnreadChannel key={u.channel_id} unread={u} />
      ))}
      <button
        class="primary"
        onClick={() => shown.forEach((u) => store.markChannelRead(u.channel_id))}
      >
        Mark all as read
      </button>
    </>
  );
}

function UnreadChannel({ unread }: { unread: Unread }) {
  const { channel_id: id, messages, has_more: hasMore } = unread;
  const place = store.placeOf(id);
  return (
    <section aria-label={place}>
      <div class="inbox-head">
        <h2>
          <button onClick={() => store.select(id)}>{place}</button>
        </h2>
        <PingCount count={store.pings.value.get(id) ?? 0} />
        <button class="small-key" aria-label={`Mark ${place} as read`} onClick={() => store.markChannelRead(id)}>
          Read
        </button>
      </div>
      {hasMore && (
        <button class="link" onClick={() => store.select(id)}>
          There are older ones too. Open the channel to see all
        </button>
      )}
      <FoundMessages messages={messages} empty="What was new here has been deleted." />
    </section>
  );
}

function Mentions() {
  const found = useSignal<Message[] | null>(null);
  const hasMore = useSignal(false);
  const busy = useSignal(false);

  async function load(older: boolean) {
    busy.value = true;
    await store.attempt(async () => {
      const page = await api.mentions(older ? found.value?.at(-1)?.id : undefined);
      const known = found.value ?? [];
      const last = page.messages.at(-1)?.id ?? '';
      // Without older ones, this is the start of the list again, and may have new ones.
      found.value = older
        ? [...known, ...page.messages]
        : [...page.messages, ...(page.has_more ? known.filter((m) => m.id < last) : [])];
      if (older || !page.has_more || found.value.length === page.messages.length) hasMore.value = page.has_more;
    });
    busy.value = false;
  }

  useEffect(() => void load(false), [store.pings.value]);

  if (!found.value) return null;
  return (
    <>
      <FoundMessages
        messages={found.value}
        places
        empty="Nobody has mentioned you or replied to you yet."
      />
      {hasMore.value && (
        <button class="link" disabled={busy.value} onClick={() => load(true)}>
          Show older ones
        </button>
      )}
    </>
  );
}
