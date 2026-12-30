// Pictures that are a message of their own: the stickers of guilds, and GIFs from KLIPY.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { Channel, CustomEmoji, Gif, Message, NewMessage } from './api';
import { Icon } from './icons';
import { noSubmit } from './poll';
import * as store from './store';

/** What can be sent in a channel. In conversations, that is what all of our guilds have. */
function stickersFor(channel: Channel): CustomEmoji[] {
  const guilds = store.guilds.value;
  return guilds.filter((g) => !channel.guild_id || g.id === channel.guild_id).flatMap((g) => g.stickers);
}

interface Props {
  channel: Channel;
  onPost: (input: NewMessage) => Promise<boolean>;
}

/** Only there when there is something to choose from. */
export function StickerButton({ channel, onPost }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const open = useSignal(false);
  const wantsGifs = useSignal(false);
  const stickers = stickersFor(channel);
  const key = store.gifKey.value;
  if (!key && !stickers.length) return null;
  const gifs = !!key && (wantsGifs.value || !stickers.length);
  const label = !key ? 'Stickers' : stickers.length ? 'Stickers and GIFs' : 'GIFs';

  async function choose(input: Partial<NewMessage>) {
    if (await onPost({ body: '', ...input })) dialog.current?.close();
  }

  return (
    <>
      <button
        type="button"
        class="icon-button"
        aria-label={label}
        title={label}
        onClick={() => {
          open.value = true;
          dialog.current?.showModal();
        }}
      >
        <Icon name="sticker" />
      </button>
      <dialog class="wide" ref={dialog} aria-label={label} onClose={() => (open.value = false)}>
        {open.value && (
          <div class="forms">
            {key && stickers.length > 0 ? (
              <div class="tabs">
                <button type="button" aria-pressed={!gifs} onClick={() => (wantsGifs.value = false)}>
                  Stickers
                </button>
                <button type="button" aria-pressed={gifs} onClick={() => (wantsGifs.value = true)}>
                  GIFs
                </button>
              </div>
            ) : (
              <h1>{label}</h1>
            )}
            {gifs ? (
              <GifSearch apiKey={key} onChoose={(gif) => choose({ gif })} />
            ) : (
              <div class="sticker-choice">
                {stickers.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    aria-label={s.name}
                    title={s.name}
                    onClick={() => choose({ sticker: s.id })}
                  >
                    <img src={`/api/emoji/${s.id}`} alt="" loading="lazy" />
                  </button>
                ))}
              </div>
            )}
            <button type="button" class="link" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </div>
        )}
      </dialog>
    </>
  );
}

/** What KLIPY answers, as far as it matters here. See https://docs.klipy.com/gifs-api. */
interface Found {
  data?: {
    data?: {
      title?: string;
      /** By size. Advertisements have none. */
      file?: Partial<Record<Size, Partial<Record<'webp' | 'gif', Picture>>>>;
    }[];
    has_next?: boolean;
  };
}
type Size = 'xs' | 'sm' | 'md' | 'hd';
type Picture = Pick<Gif, 'url' | 'width' | 'height'>;

interface Choice {
  small: Picture;
  gif: Gif;
}

async function findGifs(key: string, text: string, page: number): Promise<{ choices: Choice[]; more: boolean }> {
  const query = new URLSearchParams({
    page: String(page),
    per_page: '24',
    content_filter: 'medium',
    format_filter: 'webp,gif',
  });
  if (text) query.set('q', text);
  if (/^[a-z]{2}-[A-Z]{2}$/.test(navigator.language)) query.set('locale', navigator.language.replace('-', '_'));
  // KLIPY wants to be asked by the app itself, not by a server in between.
  const address = `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs`;
  let found: Found;
  try {
    const response = await fetch(`${address}/${text ? 'search' : 'trending'}?${query}`);
    if (!response.ok) throw new Error();
    found = await response.json();
  } catch {
    throw new Error('KLIPY cannot be reached at the moment');
  }
  const choices = (found.data?.data ?? []).flatMap(({ title, file }) => {
    const best = (...sizes: Size[]) => sizes.map((s) => file?.[s]?.webp ?? file?.[s]?.gif).find((p) => p?.url);
    const small = best('sm', 'xs', 'md', 'hd');
    const large = best('md', 'hd', 'sm', 'xs');
    if (!small || !large) return [];
    const { url, width, height } = large;
    return [{ small, gif: { url, width, height, title: title || 'GIF' } }];
  });
  return { choices, more: !!found.data?.has_next };
}

function GifSearch({ apiKey, onChoose }: { apiKey: string; onChoose: (gif: Gif) => void }) {
  const text = useSignal('');
  /** Null until there is an answer. */
  const found = useSignal<Choice[] | null>(null);
  const page = useSignal(1);
  const more = useSignal(false);
  const error = useSignal('');
  /** Answers can overtake each other. Only the one to the last question counts. */
  const asked = useRef(0);

  async function search(wanted: number) {
    const turn = ++asked.current;
    error.value = '';
    try {
      const answer = await findGifs(apiKey, text.value.trim(), wanted);
      if (turn !== asked.current) return;
      found.value = wanted > 1 ? [...(found.value ?? []), ...answer.choices] : answer.choices;
      page.value = wanted;
      more.value = answer.more;
    } catch (e) {
      if (turn === asked.current) error.value = (e as Error).message;
    }
  }

  // While writing, but not for every letter.
  useEffect(() => {
    const timer = setTimeout(() => void search(1), text.value ? 400 : 0);
    return () => clearTimeout(timer);
  }, [text.value]);

  return (
    <>
      <input
        type="search"
        aria-label="Search GIFs"
        placeholder="Search KLIPY"
        maxLength={50}
        value={text.value}
        onInput={(e) => (text.value = e.currentTarget.value)}
        onKeyDown={noSubmit}
      />
      <div class="gif-choice">
        {found.value?.map(({ small, gif }) => (
          <button key={gif.url} type="button" aria-label={gif.title} title={gif.title} onClick={() => onChoose(gif)}>
            <img src={small.url} alt="" loading="lazy" width={small.width} height={small.height} />
          </button>
        ))}
        {found.value?.length === 0 && <p>Nothing found</p>}
        {more.value && (
          <button type="button" class="link" onClick={() => search(page.value + 1)}>
            Show more
          </button>
        )}
      </div>
      {error.value && (
        <p class="error" role="alert">
          {error.value}
        </p>
      )}
      <small>Powered by KLIPY</small>
    </>
  );
}

/** The sticker or GIF in a message, if it has one. */
export function PictureMessage({ message }: { message: Message }) {
  const { sticker, gif } = message;
  if (sticker) return <StickerView key={sticker.id} sticker={sticker} />;
  if (gif) return <GifView key={gif.url} gif={gif} />;
  return null;
}

function StickerView({ sticker }: { sticker: CustomEmoji }) {
  const gone = useSignal(false);
  if (gone.value) return <p class="gone">Sticker: {sticker.name}</p>;
  return (
    <img
      class="sticker"
      src={`/api/emoji/${sticker.id}`}
      alt={`Sticker: ${sticker.name}`}
      title={sticker.name}
      draggable={false}
      onError={() => (gone.value = true)}
    />
  );
}

function GifView({ gif }: { gif: Gif }) {
  const broken = useSignal(false);
  if (broken.value) return <p class="gone">GIF: {gif.title}</p>;
  // Fits into a box of 320 by 260 with its own proportions.
  const width = Math.round(Math.min(320, (260 * gif.width) / gif.height));
  return (
    <img
      class="gif"
      src={gif.url}
      alt={`GIF: ${gif.title}`}
      title={gif.title}
      loading="lazy"
      width={gif.width}
      height={gif.height}
      style={{ maxWidth: `min(100%, ${width}px)` }}
      onError={() => (broken.value = true)}
    />
  );
}
