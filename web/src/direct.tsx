// Conversations outside of guilds: between two people, or in a small group.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Channel, type User } from './api';
import { Avatar } from './app';
import { Icon } from './icons';
import * as store from './store';

/** On top of the list of guilds. */
export function DirectButton() {
  const unread = store.conversations.value.some((c) => store.unread.value.has(c.id));
  return (
    <button
      class={`guild direct ${unread ? 'unread' : ''}`}
      aria-label="Direct messages"
      title="Direct messages"
      aria-current={store.inDirect.value ? 'true' : undefined}
      onClick={store.selectDirect}
    >
      <Icon name="chat" />
    </button>
  );
}

export function Conversations() {
  return (
    <ul>
      {store.conversations.value.map((c) => {
        const title = store.titleOf(c);
        return (
          <li key={c.id}>
            <button
              class={`channel ${store.unread.value.has(c.id) ? 'unread' : ''}`}
              aria-current={c.id === store.selectedId.value ? 'page' : undefined}
              onClick={() => store.select(c.id)}
            >
              {c.kind === 'group' ? <Icon name="people" /> : <Avatar name={title} />}
              <span class="name">{title}</span>
            </button>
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
export function PeopleDialog({ title, action, without, button, onChoose }: PeopleDialogProps) {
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
      people.value = (await api.people()).filter((p) => !without?.includes(p.id));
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
                <Avatar name={p.name} />
                <span class="name">{p.name}</span>
              </label>
            ))}
            {people.value && !shown.length && (
              <small>{people.value.length ? 'No match' : 'Nobody else is in your guilds yet'}</small>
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

/** The people in a group chat, its name, and leaving it. */
export function GroupSettings({ channel }: { channel: Channel }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const error = useSignal('');

  async function rename(e: SubmitEvent) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget as HTMLFormElement).get('name'));
    error.value = '';
    try {
      await api.renameChannel(channel.id, name);
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  function leave() {
    const warning =
      channel.members.length === 1
        ? 'You are the only one here. If you leave, all messages are deleted. Leave?'
        : 'Leave this group chat? You can only come back when someone adds you.';
    if (!confirm(warning)) return;
    dialog.current?.close();
    void store.leaveChat(channel.id);
  }

  return (
    <>
      <button
        class="icon-button"
        aria-label="Group settings"
        title="Group settings"
        onClick={() => {
          error.value = '';
          dialog.current?.showModal();
        }}
      >
        <Icon name="edit" />
      </button>
      <dialog ref={dialog} aria-label="Group settings">
        <div class="forms guild-settings">
          <form onSubmit={rename}>
            <h1>Group chat</h1>
            <label>
              Name
              <input
                name="name"
                autocomplete="off"
                maxLength={40}
                key={channel.name}
                defaultValue={channel.name}
                required
              />
            </label>
            <button class="primary">Rename</button>
          </form>
          <section>
            <h2>Members ({channel.members.length})</h2>
            <ul class="members">
              {channel.members.map((m) => (
                <li key={m.id}>
                  <Avatar name={m.name} />
                  <span class="name">{m.name}</span>
                </li>
              ))}
            </ul>
            <PeopleDialog
              title="Add people"
              action="Add"
              without={channel.members.map((m) => m.id)}
              onChoose={(people) => api.addPeople(channel.id, people)}
              button={(open) => (
                <button class="link" onClick={open}>
                  Add people
                </button>
              )}
            />
            <small>They can read everything written here so far.</small>
          </section>
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <div class="dialog-end">
            <button class="link error" onClick={leave}>
              Leave
            </button>
            <button class="link" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}
