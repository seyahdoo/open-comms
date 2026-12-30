// Passing messages on: links that lead to them, and copies of them in other channels.

import { signal, useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Message, type User } from './api';
import { Files } from './files';
import { emojiByName, FormattedText } from './format';
import { Icon } from './icons';
import { PictureMessage } from './stickers';
import * as store from './store';

export async function copyLink(message: Message) {
  const link = `${location.origin}/${store.MESSAGE}${message.id}`;
  try {
    await navigator.clipboard.writeText(link);
    store.notify('Link copied. It works for those who can see the message');
  } catch {
    prompt('Copy this link:', link);
  }
}

/** The message that is about to be forwarded. */
const forwarding = signal<Message | null>(null);

export function forward(message: Message) {
  forwarding.value = message;
}

/** Either a channel or conversation that exists, or a person without one. */
interface Place {
  id: string;
  name: string;
  person: boolean;
}

function placesFor(people: User[]): Place[] {
  const channels = store.channels.value.filter((c) => c.kind !== 'voice' && c.kind !== 'forum' && store.may(c, 'write'));
  const known = new Set(channels.flatMap((c) => (c.kind === 'direct' ? c.members.map((m) => m.id) : [])));
  const others = people.filter((p) => !known.has(p.id) && !store.blocked.value.has(p.id));
  return [
    ...channels.map((c) => ({ id: c.id, name: store.placeOf(c.id), person: false })),
    ...others.map((p) => ({ id: p.id, name: p.name, person: true })),
  ];
}

/** Is there once, for all messages. */
export function ForwardDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const people = useSignal<User[]>([]);
  const filter = useSignal('');
  const chosen = useSignal<Place | null>(null);
  const busy = useSignal(false);
  const error = useSignal('');
  const message = forwarding.value;
  const close = () => dialog.current?.close();

  useEffect(() => {
    if (!message) return;
    filter.value = '';
    chosen.value = null;
    error.value = '';
    dialog.current?.showModal();
    void store.attempt(async () => (people.value = await api.people()));
  }, [message]);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const place = chosen.value;
    if (!message || !place) return;
    const body = String(new FormData(e.currentTarget as HTMLFormElement).get('comment'));
    busy.value = true;
    error.value = '';
    try {
      const to = place.person ? (await api.openChat([place.id])).id : place.id;
      await api.forward(to, message.id, body);
      store.notify(`Forwarded to ${place.name}`);
      close();
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }

  const wanted = filter.value.trim().toLowerCase();
  const shown = message
    ? placesFor(people.value).filter((p) => p.name.toLowerCase().includes(wanted))
    : [];
  return (
    <dialog ref={dialog} aria-label="Forward message" onClose={() => (forwarding.value = null)}>
      {message && (
        <form onSubmit={submit}>
          <h1>Forward message</h1>
          <input
            type="search"
            aria-label="Find a channel or person"
            placeholder="Find a channel or person"
            value={filter.value}
            onInput={(e) => (filter.value = e.currentTarget.value)}
          />
          <div class="choices" role="group" aria-label="Forward to">
            {shown.map((p) => (
              <label class="choice" key={p.id}>
                <input
                  type="radio"
                  name="place"
                  checked={chosen.value?.id === p.id}
                  onChange={() => (chosen.value = p)}
                />
                <Icon name={p.person ? 'person' : 'chat'} />
                <span class="name">{p.name}</span>
              </label>
            ))}
            {!shown.length && <small>No match</small>}
          </div>
          <input
            name="comment"
            aria-label="Say something about it"
            placeholder="Say something about it (optional)"
            autocomplete="off"
            maxLength={4000}
          />
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <button class="primary" disabled={!chosen.value || busy.value}>
            Forward
          </button>
          <button type="button" class="link" onClick={close}>
            Cancel
          </button>
        </form>
      )}
    </dialog>
  );
}

/** What was forwarded, inside the message that did it. */
export function ForwardedMessage({ message }: { message: Message }) {
  const original = message.forwarded!;
  // Empty when we cannot see where it is from.
  const place = store.placeOf(original.channel_id);
  const time = new Date(original.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <figure class="forwarded" aria-label={`Forwarded from ${original.author_name}`}>
      <figcaption>
        <Icon name="forward" />
        <strong>{original.author_name}</strong>
        <small>{time}</small>
        {place && (
          <button class="link" onClick={() => store.followLink(original.message_id)}>
            {place}
          </button>
        )}
      </figcaption>
      {original.body && (
        <FormattedText
          body={original.body}
          known={{ names: new Map(), emoji: emojiByName(original.emoji) }}
        />
      )}
      {message.files.length > 0 && <Files files={message.files} />}
      <PictureMessage message={message} />
    </figure>
  );
}
