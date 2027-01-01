// The tags of forums: choosing them for posts, and managing the list.

import { useSignal } from '@preact/signals';
import { api, type Channel, type Message } from './api';
import { ask } from './confirm';
import { Icon } from './icons';
import * as store from './store';

/** How many a post can have. */
const MAX_CHOSEN = 5;

/** The tags of a post, without those that are gone. */
export function PostTags({ channel, post }: { channel: Channel; post: Message }) {
  const own = channel.tags.filter((t) => post.tags.includes(t.id));
  if (!own.length) return null;
  return (
    <span class="tags">
      {own.map((t) => (
        <span key={t.id} class="tag">
          {t.name}
        </span>
      ))}
    </span>
  );
}

interface ChoiceProps {
  channel: Channel;
  chosen: string[];
  onChange: (chosen: string[]) => void;
}

/** Buttons for all tags of a forum. */
export function TagChoice({ channel, chosen, onChange }: ChoiceProps) {
  if (!channel.tags.length) return null;
  // Those that are gone do not count.
  const own = chosen.filter((id) => channel.tags.some((t) => t.id === id));
  return (
    <div class="tags" role="group" aria-label="Tags">
      {channel.tags.map(({ id, name }) => {
        const on = own.includes(id);
        return (
          <button
            key={id}
            type="button"
            class="tag"
            aria-pressed={on}
            disabled={!on && own.length >= MAX_CHOSEN}
            onClick={() => onChange(on ? own.filter((o) => o !== id) : [...own, id])}
          >
            {name}
          </button>
        );
      })}
    </div>
  );
}

/** On top of an open post: its tags, which its author and those who manage channels can change. */
export function PostTagsBar({ channel, post }: { channel: Channel; post: Message }) {
  const editing = useSignal(false);
  if (!channel.tags.length || post.deleted) return null;
  const mine = post.author_id === store.me.value?.id;
  const changes = !channel.archived && (mine ? store.may(channel, 'write') : store.manages(channel));
  return (
    <div class="post-tags">
      {editing.value && changes ? (
        <TagChoice
          channel={channel}
          chosen={post.tags}
          onChange={(tags) => void store.attempt(() => api.setTags(post.id, tags))}
        />
      ) : (
        <PostTags channel={channel} post={post} />
      )}
      {changes && (
        <button class="link" onClick={() => (editing.value = !editing.value)}>
          {editing.value ? 'Done' : 'Change tags'}
        </button>
      )}
    </div>
  );
}

interface SettingsProps {
  channel: Channel;
  /** Runs an action and shows its error, if any. */
  run: (action: () => Promise<void>) => Promise<void>;
}

/** In the settings of a forum. */
export function TagSettings({ channel, run }: SettingsProps) {
  const { tags } = channel;

  function add(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const name = String(new FormData(form).get('tag'));
    void run(async () => {
      await api.updateChannel(channel.id, { tags: [...tags, { name }] });
      form.reset();
    });
  }

  function rename(id: string, input: HTMLInputElement) {
    const before = input.defaultValue;
    void run(async () => {
      try {
        const changed = tags.map((t) => (t.id === id ? { id, name: input.value } : t));
        await api.updateChannel(channel.id, { tags: changed });
      } catch (e) {
        input.value = before;
        throw e;
      }
    });
  }

  async function remove(id: string, name: string) {
    if (!(await ask(`Delete the tag ${name}? It is taken from all posts.`, 'Delete'))) return;
    void run(() => api.updateChannel(channel.id, { tags: tags.filter((t) => t.id !== id) }));
  }

  return (
    <section class="groups">
      <h2>Tags</h2>
      <p>
        <small>People can choose up to {MAX_CHOSEN} of them for a post, and list only posts with one of them.</small>
      </p>
      {tags.length > 0 && (
        <ul class="section-list" aria-label="Tags">
          {tags.map(({ id, name }) => (
            <li key={id}>
              <input
                aria-label={`Name of ${name}`}
                autocomplete="off"
                maxLength={30}
                key={name}
                defaultValue={name}
                onChange={(e) => rename(id, e.currentTarget)}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              />
              <button class="icon-button" aria-label={`Delete ${name}`} title="Delete" onClick={() => remove(id, name)}>
                <Icon name="trash" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form class="inline-form" onSubmit={add}>
        <input name="tag" aria-label="New tag" placeholder="New tag" autocomplete="off" maxLength={30} required />
        <button class="primary">Add tag</button>
      </form>
    </section>
  );
}
