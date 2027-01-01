// What is about a channel as a whole: its settings, members and pinned messages.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Channel, type Message } from './api';
import { ask } from './confirm';
import { PeopleDialog } from './direct';
import { FoundMessages } from './found';
import { ChannelRules } from './groups';
import { Icon } from './icons';
import { PageTop } from './menu';
import { duration, SLOW } from './moderation';
import { Avatar } from './profile';
import { StatusSigns } from './status';
import * as store from './store';
import { TagSettings } from './tags';

export function ChannelIcon({ channel }: { channel: Channel }) {
  if ((channel.kind === 'text' || channel.kind === 'forum') && channel.private) return <Icon name="lock" />;
  const icons = { text: 'hash', voice: 'speaker', forum: 'forum', direct: 'person', group: 'people' } as const;
  return <Icon name={icons[channel.kind]} />;
}

/** One line under the header. A click shows all of a long topic. */
export function Topic({ channel }: { channel: Channel }) {
  const open = useSignal(false);
  if (!channel.topic) return null;
  return (
    <button
      class={`topic ${open.value ? 'open' : ''}`}
      aria-label={`Topic: ${channel.topic}`}
      aria-expanded={open.value}
      onClick={() => (open.value = !open.value)}
    >
      {channel.topic}
    </button>
  );
}

export function PinnedMessages({ channel }: { channel: Channel }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pins = useSignal<Message[] | null>(null);

  function open() {
    pins.value = null;
    dialog.current?.showModal();
    void store.attempt(async () => (pins.value = await api.pins(channel.id)));
  }

  return (
    <>
      <button class="icon-button" aria-label="Pinned messages" title="Pinned messages" onClick={open}>
        <Icon name="pin" />
      </button>
      <dialog class="wide" ref={dialog} aria-label="Pinned messages">
        <div class="forms">
          <h1>Pinned messages</h1>
          {pins.value && (
            <FoundMessages
              messages={pins.value}
              empty="Nothing is pinned here. To pin a message, open “More” next to it."
              onOpen={() => dialog.current?.close()}
            />
          )}
          <button class="link" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}

/** Together with what it is now, which may have been chosen elsewhere. */
const slowChoices = (now: number) => [...new Set([...SLOW, now])].sort((a, b) => a - b);

/** For everyone in a group chat or a channel that not everyone sees, and for those who manage a channel. */
export function ChannelSettings({ channel }: { channel: Channel }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const error = useSignal('');
  const group = channel.kind === 'group';
  const sections = store.guilds.value.find((g) => g.id === channel.guild_id)?.sections ?? [];
  const closed = group || channel.private;
  const manages = store.manages(channel);
  if (channel.kind === 'direct' || !(manages || closed)) return null;
  const label = group ? 'Group settings' : 'Channel settings';

  async function run(action: () => Promise<void>, close: boolean) {
    error.value = '';
    try {
      await action();
      if (close) dialog.current?.close();
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  function save(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    // Voice channels have no topic.
    const section = data.get('section');
    const change = {
      name: String(data.get('name')),
      topic: String(data.get('topic') ?? ''),
      ...(section !== null && { section_id: String(section) }),
      ...(data.has('slow') && { slow_seconds: Number(data.get('slow')) }),
    };
    void run(() => api.updateChannel(channel.id, change), true);
  }

  async function remove() {
    const what = channel.kind !== 'voice' ? ' and all its messages' : '';
    if (await ask(`Delete ${channel.name}${what}? This cannot be undone.`, 'Delete channel')) {
      void run(() => api.deleteChannel(channel.id), true);
    }
  }

  async function setArchived(on: boolean) {
    const question = `Archive ${channel.name}? It can still be read, but nobody can write in it or join calls.`;
    if (on && !(await ask(question, 'Archive'))) return;
    void run(() => api.setArchived(channel.id, on), true);
  }

  async function leave() {
    const warning =
      channel.members.length === 1
        ? 'You are the only one here. If you leave, all messages are deleted. Leave?'
        : 'Leave this group chat? You can only come back when someone adds you.';
    if (!(await ask(warning, 'Leave'))) return;
    dialog.current?.close();
    void store.leaveChat(channel.id);
  }

  return (
    <>
      <button
        class="icon-button"
        aria-label={label}
        title={label}
        onClick={() => {
          error.value = '';
          dialog.current?.showModal();
        }}
      >
        <Icon name="settings" />
      </button>
      <dialog class="page" ref={dialog} aria-label={label}>
        <PageTop title={label} />
        <div class="forms guild-settings">
          <h1>{group ? 'Group chat' : label}</h1>
          {manages && (
            <form onSubmit={save} key={`${channel.name}/${channel.topic}/${channel.section_id}/${channel.slow_seconds}`}>
              <label>
                Name
                <input name="name" autocomplete="off" maxLength={40} defaultValue={channel.name} required />
              </label>
              {(channel.kind === 'text' || channel.kind === 'forum') && (
                <label>
                  Topic
                  <input name="topic" autocomplete="off" maxLength={250} defaultValue={channel.topic} />
                </label>
              )}
              {sections.length > 0 && (
                <label>
                  Section
                  <select name="section" defaultValue={channel.section_id ?? ''}>
                    <option value="">None</option>
                    {sections.map((s) => (
                      <option key={s.id} value={s.id} selected={s.id === channel.section_id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(channel.kind === 'text' || channel.kind === 'forum') && (
                <label>
                  Slow mode
                  <select name="slow" defaultValue={String(channel.slow_seconds)}>
                    {slowChoices(channel.slow_seconds).map((seconds) => (
                      <option key={seconds} value={seconds} selected={seconds === channel.slow_seconds}>
                        {seconds ? `One message every ${duration(seconds)}` : 'Off'}
                      </option>
                    ))}
                  </select>
                  <small>Does not hold for those who manage channels or delete messages here</small>
                </label>
              )}
              <button class="primary">Save</button>
            </form>
          )}
          {manages && channel.kind === 'forum' && (
            <TagSettings channel={channel} run={(action) => run(action, false)} />
          )}
          <ChannelRules channel={channel} run={(action) => run(action, false)} />
          {closed && (
            <section>
              <h2>{group ? 'Members' : 'People who see this'} ({channel.members.length})</h2>
              <ul class="members">
                {channel.members.map((m) => (
                  <li key={m.id}>
                    <Avatar name={m.name} presence />
                    <span class="name" title={m.name}>
                      {store.calledAt(channel.id, m.id, m.name)}
                    </span>
                    <StatusSigns name={m.name} text />
                  </li>
                ))}
              </ul>
              {group && (
                <>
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
                  <p>
                    <small>They can read everything written here so far.</small>
                  </p>
                </>
              )}
            </section>
          )}
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <div class="dialog-end">
            {group && (
              <button class="link error" onClick={leave}>
                Leave
              </button>
            )}
            {manages && !group && (
              <>
                <button class="link" onClick={() => setArchived(!channel.archived)}>
                  {channel.archived ? 'Unarchive' : 'Archive'}
                </button>
                <button class="link error" onClick={remove}>
                  Delete channel
                </button>
              </>
            )}
            <button class="link close" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}
