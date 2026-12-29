// Finding messages again.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Message } from './api';
import { FoundMessages } from './found';
import { Icon } from './icons';
import * as store from './store';

type Scope = 'all' | 'guild' | 'channel';

export function SearchButton() {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const text = useSignal('');
  const scope = useSignal<Scope>('all');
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
    if (!words) {
      found.value = null;
      hasMore.value = false;
      return;
    }
    busy.value = true;
    await store.attempt(async () => {
      const last = more ? found.value?.at(-1) : undefined;
      const answer = await api.search({
        text: words,
        ...(scope.value === 'guild' && guild && { guild: guild.id }),
        ...(scope.value === 'channel' && channel && { channel: channel.id }),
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
  }, [text.value, scope.value]);

  function open() {
    if (dialog.current!.open) return;
    // The open channel may be another one than last time.
    if (scope.value !== 'all') scope.value = 'all';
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
      <dialog class="wide search" ref={dialog} aria-label="Search">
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
              value={scope.value}
              onChange={(e) => (scope.value = e.currentTarget.value as Scope)}
            >
              <option value="all">Everywhere</option>
              {guild && <option value="guild">{guild.name}</option>}
              {channel && channel.kind !== 'voice' && (
                <option value="channel">{store.titleOf(channel)}</option>
              )}
            </select>
          </div>
          {found.value && (
            <FoundMessages
              messages={found.value}
              places
              empty="Nothing found. All of the words have to be in the message."
              onOpen={() => dialog.current?.close()}
            />
          )}
          {hasMore.value && (
            <button class="link" disabled={busy.value} onClick={() => search(true)}>
              Show older ones
            </button>
          )}
          <button class="link" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}
