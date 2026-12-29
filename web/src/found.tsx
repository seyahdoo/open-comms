// Lists of messages outside of their channel, which lead to where they were written.

import type { Message } from './api';
import { Avatar } from './app';
import { plain } from './format';
import { Icon } from './icons';
import * as store from './store';

interface Props {
  messages: Message[];
  /** What to say when there are none. */
  empty: string;
  /** Runs before a message is shown in its channel. */
  onOpen: () => void;
}

export function FoundMessages({ messages, empty, onOpen }: Props) {
  if (!messages.length) return <p>{empty}</p>;
  return (
    <ul class="found">
      {messages.map((m) => (
        <li key={m.id}>
          <FoundMessage message={m} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

export function FoundMessage({ message, onOpen }: { message: Message; onOpen: () => void }) {
  return (
    <button
      class="found-message"
      onClick={() => {
        onOpen();
        void store.show(message);
      }}
    >
      <Avatar name={message.author_name} />
      <span class="message-main">
        <span class="meta">
          <strong>{message.author_name}</strong>
          <small>{new Date(message.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small>
        </span>
        <span class="body">{plain(message.body)}</span>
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
