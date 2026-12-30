// A window about one person: who they are, and what we can do.

import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { Guild, User } from './api';
import { Avatar } from './profile';
import { StatusSigns } from './status';
import * as store from './store';

/** Who is shown, and the guild in which we saw them. */
const shown = signal<{ person: User; guild: string | undefined } | null>(null);

export function showPerson(person: User, guild: Guild | undefined) {
  shown.value = { person, guild: guild?.id };
}

const ROLES = { owner: 'Owner', admin: 'Admin', member: '' };

/** Is there once, for all people. */
export function PersonDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const open = shown.value;
  const close = () => dialog.current?.close();

  useEffect(() => {
    if (open) dialog.current!.showModal();
  }, [open]);

  function content() {
    if (!open) return null;
    const { id, name } = open.person;
    const guild = store.guilds.value.find((g) => g.id === open.guild);
    const called = store.calledIn(guild, id, name);
    const known = store.people.value.get(name);
    const own = id === store.me.value?.id;
    const blocked = store.blocked.value.has(id);
    const groups = guild?.groups.filter((g) => g.member_ids.includes(id)) ?? [];
    const role = guild ? ROLES[store.roleIn(guild, id)] : '';
    return (
      <div class="forms person-card">
        <div class="picture-choice">
          <Avatar name={name} presence />
          <div>
            <h1 class={store.tint(store.colorIn(guild, id))}>{called}</h1>
            {called !== name && <small>{name}</small>}
            <StatusSigns name={name} text />
          </div>
        </div>
        {known?.bio && <p class="bio">{known.bio}</p>}
        {!known && <p>You are in no guild or conversation together.</p>}
        {(role || groups.length > 0) && (
          <section>
            <h2>In {guild!.name}</h2>
            <span class="tags">
              {role && <span class="tag">{role}</span>}
              {groups.map((g) => (
                <span key={g.id} class={`tag ${store.tint(g.color)}`}>
                  {g.name}
                </span>
              ))}
            </span>
          </section>
        )}
        {!own && known && (
          <div class="row">
            {!blocked && (
              <button
                class="primary"
                onClick={async () => {
                  if (await store.attempt(() => store.openChat([id]))) closeAll();
                }}
              >
                Send message
              </button>
            )}
            <button class="link" onClick={() => store.setBlocked({ id, name: called }, !blocked)}>
              {blocked ? 'Unblock' : 'Block'}
            </button>
          </div>
        )}
        <button class="link" onClick={close}>
          Close
        </button>
      </div>
    );
  }

  return (
    <dialog ref={dialog} aria-label="Profile" onClose={() => (shown.value = null)}>
      {content()}
    </dialog>
  );
}

/** The conversation is behind this window, and perhaps behind that of the guild. */
function closeAll() {
  document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((dialog) => dialog.close());
}
