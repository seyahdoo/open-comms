// Conversations outside of guilds: between two people, or in a small group.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Channel, type User } from './api';
import { Icon } from './icons';
import { NewsCount, PingCount } from './mention';
import { Avatar } from './profile';
import { StatusSigns } from './status';
import * as store from './store';

/** On top of the list of guilds. */
export function DirectButton() {
  const unread = store.conversations.value.some((c) => store.unread.value.has(c.id));
  const pings = store.conversations.value.reduce(
    (sum, c) => sum + (store.pings.value.get(c.id) ?? 0),
    0,
  );
  return (
    <button
      class={`guild direct ${unread ? 'unread' : ''}`}
      aria-label="Direct messages"
      title="Direct messages"
      aria-current={store.inDirect.value ? 'true' : undefined}
      onClick={store.selectDirect}
    >
      <Icon name="chat" />
      <PingCount count={pings} />
    </button>
  );
}

/** Takes a conversation out of the list. Nothing is lost, so it does not ask. */
export function CloseButton({ channel }: { channel: Channel }) {
  if (channel.guild_id !== null) return null;
  return (
    <button
      class="icon-button"
      aria-label="Close conversation"
      title="Close conversation"
      onClick={() => store.closeChat(channel.id)}
    >
      <Icon name="close" />
    </button>
  );
}

export function Conversations() {
  return (
    <ul>
      {store.conversations.value.map((c) => {
        const title = store.titleOf(c);
        return (
          <li key={c.id} class="conversation">
            <button
              class={`channel ${store.stateOf(c)}`}
              aria-current={c.id === store.shownId.value ? 'page' : undefined}
              onClick={() => store.select(c.id)}
            >
              {c.kind === 'group' ? <Icon name="people" /> : <Avatar name={title} presence />}
              <span class="name">{title}</span>
              {c.kind === 'direct' && <StatusSigns name={title} />}
              {!!store.rooms.value.get(c.id)?.length && (
                <span role="img" aria-label="In a call" title="In a call">
                  <Icon name="phone" />
                </span>
              )}
              <NewsCount channel={c.id} />
            </button>
            {!store.phone.value && (
              <button
                class="icon-button"
                aria-label={`Close ${title}`}
                title="Close conversation"
                onClick={() => store.closeChat(c.id)}
              >
                <Icon name="close" />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function NoConversation() {
  return (
    <div class="empty">
      <p>Write to someone from your guilds. Only the people in a conversation can see it.</p>
      <PeopleDialog
        title="New message"
        action="Start"
        onChoose={store.openChat}
        button={(open) => (
          <button class="primary" onClick={open}>
            New message
          </button>
        )}
      />
    </div>
  );
}

export function NewChat() {
  return (
    <PeopleDialog
      title="New message"
      action="Start"
      onChoose={store.openChat}
      button={(open) => (
        <button class="icon-button" aria-label="New message" title="New message" onClick={open}>
          <Icon name="plus" />
        </button>
      )}
    />
  );
}

interface PeopleDialogProps {
  title: string;
  /** What the button that confirms the choice says. */
  action: string;
  /** People who are not offered. */
  without?: string[];
  button: (open: () => void) => preact.JSX.Element;
  onChoose: (people: string[]) => Promise<unknown>;
}

/** Lets someone choose people from their guilds. */
export function PeopleDialog(props: PeopleDialogProps) {
  const { title, action, button, onChoose } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const people = useSignal<User[] | null>(null);
  const chosen = useSignal<ReadonlySet<string>>(new Set());
  const filter = useSignal('');
  const error = useSignal('');

  async function run(work: () => Promise<unknown>): Promise<boolean> {
    error.value = '';
    try {
      await work();
      return true;
    } catch (e) {
      error.value = (e as Error).message;
      return false;
    }
  }

  function open() {
    chosen.value = new Set();
    filter.value = '';
    dialog.current?.showModal();
    void run(async () => {
      const without = [store.me.value?.id, ...(props.without ?? [])];
      const all = await api.people();
      people.value = all.filter((p) => !without.includes(p.id));
    });
  }

  function toggle(id: string) {
    const next = new Set(chosen.value);
    if (!next.delete(id)) next.add(id);
    chosen.value = next;
  }

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (await run(() => onChoose([...chosen.value]))) dialog.current?.close();
  }

  const wanted = filter.value.trim().toLowerCase();
  const shown = (people.value ?? []).filter((p) => p.name.toLowerCase().includes(wanted));
  return (
    <>
      {button(open)}
      <dialog ref={dialog} aria-label={title}>
        <form onSubmit={submit}>
          <h1>{title}</h1>
          <input
            type="search"
            aria-label="Find people"
            placeholder="Find people"
            autocomplete="off"
            value={filter.value}
            onInput={(e) => (filter.value = e.currentTarget.value)}
            // Enter would start with whoever has been chosen so far.
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
          <div class="choices">
            {shown.map((p) => (
              <label class="choice" key={p.id}>
                <input type="checkbox" checked={chosen.value.has(p.id)} onChange={() => toggle(p.id)} />
                <Avatar name={p.name} presence />
                <span class="name">{p.name}</span>
              </label>
            ))}
            {people.value && !shown.length && (
              <small>
                {people.value.length
                  ? 'No match'
                  : props.without
                    ? 'Everybody is here already'
                    : 'Nobody else is in your guilds yet'}
              </small>
            )}
          </div>
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <button class="primary" disabled={!chosen.value.size}>
            {action}
          </button>
          <button type="button" class="link" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
        </form>
      </dialog>
    </>
  );
}
