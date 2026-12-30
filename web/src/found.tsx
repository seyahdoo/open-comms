// Lists of messages outside of their channel, which lead to where they were written.

import type { Message } from './api';
import { plain } from './format';
import { Icon } from './icons';
import { Avatar } from './profile';
import * as store from './store';

interface Props {
  messages: Message[];
  /** What to say when there are none. */
  empty: string;
  /** Whether to say where each was written. */
  places?: boolean;
  /** Runs before a message is shown in its channel. */
  onOpen?: () => void;
}

export function FoundMessages({ messages, empty, places = false, onOpen }: Props) {
  if (!messages.length) return <p>{empty}</p>;
  return (
    <ul class="found">
      {messages.map((m) => (
        <li key={m.id}>
          <FoundMessage message={m} place={places} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

export function FoundMessage(props: { message: Message; place: boolean; onOpen?: () => void }) {
  const { message, place, onOpen } = props;
  return (
    <button
      class="found-message"
      onClick={() => {
        onOpen?.();
        void store.show(message);
      }}
    >
      <Avatar name={message.author_name} />
      <span class="message-main">
        <span class="meta">
          <strong class={store.tintOf(message)} title={message.author_name}>
            {store.authorOf(message)}
          </strong>
          <small>{new Date(message.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small>
        </span>
        {place && <small class="place">{store.placeOf(message.channel_id)}</small>}
        {message.title && <strong class="post-title">{message.title}</strong>}
        {message.body && <span class="body">{plain(message.body)}</span>}
        {message.forwarded && (
          <span class="body">
            <Icon name="forward" /> {message.forwarded.author_name}: {plain(message.forwarded.body)}
          </span>
        )}
        {message.sticker && <span class="body">Sticker: {message.sticker.name}</span>}
        {message.gif && <span class="body">GIF: {message.gif.title}</span>}
        {message.files.map((f) => (
          <span key={f.id} class="found-file">
            <Icon name="file" />
            <span class="name">{f.name}</span>
          </span>
        ))}
      </span>
    </button>
  );
}
