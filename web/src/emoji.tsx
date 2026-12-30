// Emoji: the usual ones, and those that people add to their guild.

import { useSignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { api, type Channel, type CustomEmoji, type Guild } from './api';
import { Icon } from './icons';
import * as store from './store';

const USUAL = [...'👍👎😂😍😮😢😡🎉🔥👀🙏👏💯✅❌🚀🤔😎🥳💡☕🐛💜🤝'];

export function EmojiPicture({ emoji }: { emoji: CustomEmoji }) {
  const gone = useSignal(false);
  const text = `:${emoji.name}:`;
  if (gone.value) return <>{text}</>;
  return (
    <img
      class="emoji"
      src={`/api/emoji/${emoji.id}`}
      alt={text}
      title={text}
      draggable={false}
      onError={() => (gone.value = true)}
    />
  );
}

/** Reactions with an emoji of a guild are stored as `name:id`. */
const reactionWith = (emoji: CustomEmoji) => `${emoji.name}:${emoji.id}`;

function customIn(reaction: string): CustomEmoji | null {
  const [name, id] = reaction.split(':');
  return id ? { name: name!, id } : null;
}

export function ReactionSign({ reaction }: { reaction: string }) {
  const custom = customIn(reaction);
  return custom ? <EmojiPicture key={custom.id} emoji={custom} /> : <>{reaction}</>;
}

export function reactionName(reaction: string): string {
  const custom = customIn(reaction);
  return custom ? `:${custom.name}:` : reaction;
}

/** What can be used in a channel. In conversations, that is what all of our guilds have. */
export function emojiFor(channel: Channel): CustomEmoji[] {
  const guilds = store.guilds.value;
  if (channel.guild_id) return guilds.find((g) => g.id === channel.guild_id)?.emoji ?? [];
  const all = new Map<string, CustomEmoji>();
  for (const emoji of guilds.flatMap((g) => g.emoji)) {
    if (!all.has(emoji.name)) all.set(emoji.name, emoji);
  }
  return [...all.values()];
}

export function ReactionPicker({ channel, onPick }: { channel: Channel; onPick: (reaction: string) => void }) {
  return (
    <div class="picker" role="group" aria-label="Reactions">
      {USUAL.map((emoji) => (
        <button key={emoji} onClick={() => onPick(emoji)}>
          {emoji}
        </button>
      ))}
      {emojiFor(channel).map((emoji) => (
        <button key={emoji.id} onClick={() => onPick(reactionWith(emoji))}>
          <EmojiPicture emoji={emoji} />
        </button>
      ))}
    </div>
  );
}

const SIZE = 128;
const MAX_BYTES = 256 * 1024;

/** Makes a picture small. Animations would stop, so those have to be small already. */
async function makeEmoji(file: File): Promise<Blob> {
  if (file.type === 'image/gif') {
    if (file.size > MAX_BYTES) throw new Error('GIFs can have up to 256 KB');
    return file;
  }
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error('Your browser cannot read that picture');
  }
  const { width, height } = image;
  if (file.type === 'image/webp' && file.size <= MAX_BYTES && Math.max(width, height) <= SIZE) {
    image.close();
    return file; // It may be an animation.
  }
  const scale = Math.min(1, SIZE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('That picture could not be changed'))));
  });
}

/** `Party Parrot.gif` becomes `party_parrot`. */
const nameFor = (file: string) =>
  file
    .replace(/\.\w+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);

interface Props {
  guild: Guild;
  /** Runs an action and shows its error, if any. */
  run: (action: () => Promise<void>) => Promise<void>;
}

/** The emoji of a guild, in its window. */
export function GuildEmoji({ guild, run }: Props) {
  const manages = store.allows(guild, store.me.value?.id, 'manage_emoji');
  const file = useRef<HTMLInputElement>(null);
  const name = useSignal('');
  const busy = useSignal(false);
  if (!manages && !guild.emoji.length) return null;

  async function add(e: SubmitEvent) {
    e.preventDefault();
    busy.value = true;
    await run(async () => {
      const picture = file.current!.files![0];
      if (!picture) throw new Error('Choose a picture first');
      await api.addEmoji(guild.id, name.value.replaceAll(':', ''), await makeEmoji(picture));
      file.current!.value = '';
      name.value = '';
    });
    busy.value = false;
  }

  function remove(emoji: CustomEmoji) {
    if (!confirm(`Delete :${emoji.name}:? Where it was used, only the name will be left.`)) return;
    void run(() => api.removeEmoji(guild.id, emoji.id));
  }

  return (
    <section class="groups">
      <h2>Emoji{guild.emoji.length > 0 && ` (${guild.emoji.length})`}</h2>
      <p>
        <small>Write :name: in a message, or choose them as a reaction.</small>
      </p>
      {guild.emoji.length > 0 && (
        <ul class="emoji-list">
          {guild.emoji.map((emoji) => (
            <li key={emoji.id}>
              <EmojiPicture emoji={emoji} />
              <span class="name">:{emoji.name}:</span>
              {manages && (
                <button
                  class="icon-button"
                  aria-label={`Delete :${emoji.name}:`}
                  title="Delete"
                  onClick={() => remove(emoji)}
                >
                  <Icon name="trash" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {manages && (
        <form onSubmit={add}>
          <input
            ref={file}
            type="file"
            accept="image/*"
            aria-label="Picture for a new emoji"
            onChange={(e) => {
              const chosen = e.currentTarget.files![0];
              if (chosen && !name.value) name.value = nameFor(chosen.name);
            }}
          />
          <div class="inline-form">
            <input
              aria-label="Name of the new emoji"
              placeholder="Name"
              autocomplete="off"
              autocapitalize="none"
              maxLength={34}
              value={name.value}
              onInput={(e) => (name.value = e.currentTarget.value)}
              required
            />
            <button class="primary" disabled={busy.value}>
              Add emoji
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
