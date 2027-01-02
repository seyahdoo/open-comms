// Finding messages again.

import { useComputed, useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Channel, type Message, type Search } from './api';
import { FoundMessages } from './found';
import { Icon } from './icons';
import { PageTop } from './menu';
import * as store from './store';

/** `all`, or `guild:` or `channel:` with an id. */
type Place = string;

/** The start of a day that is written as `2026-12-30`, or of a later one. */
function dayAt(date: string, later = 0): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(year, month - 1, day + later).getTime();
}

const HAS: [NonNullable<Search['has']>, string][] = [
  ['file', 'Files'],
  ['picture', 'Pictures'],
  ['link', 'Links'],
  ['poll', 'Polls'],
];

export function SearchButton() {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const text = useSignal('');
  const place = useSignal<Place>('all');
  const filtering = useSignal(false);
  const author = useSignal('');
  /** Days, as the browser writes them. */
  const from = useSignal('');
  const to = useSignal('');
  const has = useSignal<Search['has'] | ''>('');
  /** How many filters are set. They count also while they are folded away. */
  const filters = useComputed(
    () => [author, from, to, has].filter((filter) => filter.value).length,
  );
  /** Null while nothing was searched for yet. */
  const found = useSignal<Message[] | null>(null);
  const hasMore = useSignal(false);
  const busy = useSignal(false);
  /** Answers can overtake each other. Only the one to the last question counts. */
  const asked = useRef(0);

  const channel = store.selected.value;
  const guild = store.guild.value;

  async function search(more: boolean) {
    const turn = ++asked.current;
    const words = text.value.trim();
    if (!words && !filters.value) {
      found.value = null;
      hasMore.value = false;
      // An answer that is still on its way no longer counts.
      busy.value = false;
      return;
    }
    busy.value = true;
    await store.attempt(async () => {
      const last = more ? found.value?.at(-1) : undefined;
      const [where, id] = place.value === 'all' ? [] : place.value.split(':');
      const answer = await api.search({
        text: words,
        ...(where && { [where]: id }),
        ...(author.value && { author: author.value }),
        ...(from.value && { since: dayAt(from.value) }),
        ...(to.value && { until: dayAt(to.value, 1) }),
        ...(has.value && { has: has.value }),
        ...(last && { before: last.id }),
      });
      if (turn !== asked.current) return;
      found.value = [...(last ? found.value! : []), ...answer.messages];
      hasMore.value = answer.has_more;
    });
    if (turn === asked.current) busy.value = false;
  }

  // While writing, but not for every letter.
  useEffect(() => {
    const timer = setTimeout(() => void search(false), 300);
    return () => clearTimeout(timer);
  }, [text.value, place.value, author.value, from.value, to.value, has.value]);

  function open() {
    if (dialog.current!.open) return;
    // The open channel may be another one than last time.
    place.value = 'all';
    dialog.current!.showModal();
    input.current!.select();
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      if (!document.querySelector('dialog[open]')) open();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <>
      <button class="icon-button" aria-label="Search" title="Search (Ctrl+K)" onClick={open}>
        <Icon name="search" />
      </button>
      <dialog class="wide search page" ref={dialog} aria-label="Search">
        <PageTop title="Search" />
        <div class="forms">
          <div class="search-form" role="search">
            <input
              ref={input}
              type="search"
              aria-label="Search messages"
              placeholder="Search messages and files"
              maxLength={200}
              value={text.value}
              onInput={(e) => (text.value = e.currentTarget.value)}
            />
            <select
              aria-label="Where"
              value={place.value}
              onChange={(e) => (place.value = e.currentTarget.value)}
            >
              <option value="all">Everywhere</option>
              {guild && <option value={`guild:${guild.id}`}>{guild.name}</option>}
              {channel && channel.kind !== 'voice' && <ChannelOption channel={channel} />}
              <OtherPlaces />
            </select>
            <button
              class={`icon-button ${filters.value ? 'on' : ''}`}
              aria-label="Filters"
              title="Filters"
              aria-expanded={filtering.value}
              onClick={() => (filtering.value = !filtering.value)}
            >
              <Icon name="settings" />
            </button>
          </div>
          {filtering.value && (
            <div class="search-filters" role="group" aria-label="Filters">
              <label>
                From
                <select value={author.value} onChange={(e) => (author.value = e.currentTarget.value)}>
                  <option value="">Anyone</option>
                  {[...store.people.value.values()]
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                With
                <select
                  value={has.value}
                  onChange={(e) => (has.value = e.currentTarget.value as Search['has'] | '')}
                >
                  <option value="">Anything</option>
                  {HAS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                First day
                <input
                  type="date"
                  value={from.value}
                  max={to.value}
                  onChange={(e) => (from.value = e.currentTarget.value)}
                />
              </label>
              <label>
                Last day
                <input
                  type="date"
                  value={to.value}
                  min={from.value}
                  onChange={(e) => (to.value = e.currentTarget.value)}
                />
              </label>
              {filters.value > 0 && (
                <button
                  class="link"
                  onClick={() => {
                    author.value = from.value = to.value = has.value = '';
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          )}
          {found.value && (
            <FoundMessages
              messages={found.value}
              places
              empty="Nothing found. All of the words and filters have to fit the message."
              onOpen={() => dialog.current?.close()}
            />
          )}
          {hasMore.value && (
            <button class="link" disabled={busy.value} onClick={() => search(true)}>
              Show older ones
            </button>
          )}
          <button class="link close" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}

const ChannelOption = ({ channel }: { channel: Channel }) => (
  <option value={`channel:${channel.id}`}>{store.titleOf(channel)}</option>
);

/** All that is not open at the moment. */
function OtherPlaces() {
  const open = store.selected.value;
  const written = store.channels.value.filter((c) => c.kind !== 'voice' && c !== open);
  // Also closed ones.
  const chats = store.channels.value.filter((c) => c.guild_id === null && c !== open).sort(store.byNews);
  return (
    <>
      {store.guilds.value.map((g) => (
        <optgroup key={g.id} label={g.name}>
          {g !== store.guild.value && <option value={`guild:${g.id}`}>All of {g.name}</option>}
          {written
            .filter((c) => c.guild_id === g.id)
            .map((c) => (
              <ChannelOption key={c.id} channel={c} />
            ))}
        </optgroup>
      ))}
      {chats.length > 0 && (
        <optgroup label="Direct messages">
          {chats.map((c) => (
            <ChannelOption key={c.id} channel={c} />
          ))}
        </optgroup>
      )}
    </>
  );
}
