// People whom we do not want to hear from.

import { useSignal } from '@preact/signals';
import type { ComponentChildren, RefObject } from 'preact';
import { useEffect } from 'preact/hooks';
import { api, type Channel, type User } from './api';
import { Problem, useAction } from './confirm';
import { Icon } from './icons';
import { Avatar } from './profile';
import * as store from './store';

/** On top of a conversation between two people. */
export function BlockButton({ channel }: { channel: Channel }) {
  const partner = store.partnerIn(channel);
  if (!partner) return null;
  const on = store.blocked.value.has(partner.id);
  const label = `${on ? 'Unblock' : 'Block'} ${partner.name}`;
  return (
    <button
      class={`icon-button ${on ? 'off' : ''}`}
      aria-label={label}
      title={label}
      onClick={() => store.setBlocked(partner, !on)}
    >
      <Icon name="ban" />
    </button>
  );
}

interface RowProps {
  row: RefObject<HTMLElement | null>;
  onShow: () => void;
  /** Replies below it, which may be by others. */
  children: ComponentChildren;
}

/** Stands for a message by someone whom we have blocked. */
export function BlockedRow({ row, onShow, children }: RowProps) {
  return (
    <article class="message" ref={row}>
      <span class="avatar gone" aria-hidden="true" />
      <div class="message-main">
        <p class="gone">
          Message by someone you blocked{' '}
          <button class="link" onClick={onShow}>
            Show
          </button>
        </p>
        {children}
      </div>
    </article>
  );
}

/** In the window for our account. */
export function BlockedPeople() {
  const people = useSignal<User[] | null>(null);
  const { error, busy, run } = useAction();
  // Also when it was changed on another device.
  useEffect(() => void run(async () => void (people.value = await api.blocked())), [store.blocked.value]);

  return (
    <>
      <p>
        To block someone, open “More” next to one of their messages, or use the button on top of your
        conversation with them.
      </p>
      {people.value?.length === 0 && <small>You have not blocked anyone.</small>}
      <ul class="devices">
        {people.value?.map((p) => (
          <li key={p.id}>
            <Avatar name={p.name} />
            <div>{p.name}</div>
            <button
              class="link"
              aria-label={`Unblock ${p.name}`}
              disabled={busy.value}
              onClick={() => run(() => api.setBlocked(p.id, false))}
            >
              Unblock
            </button>
          </li>
        ))}
      </ul>
      <Problem text={error.value} />
    </>
  );
}
