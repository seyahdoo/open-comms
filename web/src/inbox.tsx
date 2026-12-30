// One page with everything that is new, and with all that was meant for us.

import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { api, type Message, type Unread } from './api';
import { FoundMessages } from './found';
import { Icon } from './icons';
import { PingCount } from './mention';
import * as store from './store';

/** In the list of guilds. */
export function InboxButton() {
  return (
    <button
      class={`guild direct ${store.unread.value.size ? 'unread' : ''}`}
      aria-label="Inbox"
      title="Inbox: everything unread"
      aria-current={store.inboxOpen.value ? 'true' : undefined}
      onClick={store.openInbox}
    >
      <Icon name="inbox" />
    </button>
  );
}

export function Inbox() {
  const mentions = useSignal(false);
  return (
    <div class="inbox">
      <div class="tabs">
        <button aria-pressed={!mentions.value} onClick={() => (mentions.value = false)}>
          Unread
        </button>
        <button aria-pressed={mentions.value} onClick={() => (mentions.value = true)}>
          Mentions
        </button>
      </div>
      {mentions.value ? <Mentions /> : <UnreadChannels />}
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
  if (!shown.length) return <p class="empty">You have read everything.</p>;
  return (
    <>
      <button
        class="link all-read"
        onClick={() => shown.forEach((u) => store.markChannelRead(u.channel_id))}
      >
        Mark all as read
      </button>
      {shown.map((u) => (
        <UnreadChannel key={u.channel_id} unread={u} />
      ))}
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
        <button class="link" aria-label={`Mark ${place} as read`} onClick={() => store.markChannelRead(id)}>
          Mark as read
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
