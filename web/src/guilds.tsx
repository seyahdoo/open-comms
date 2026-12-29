// The list of guilds, and everything that is about a guild as a whole.

import { signal, useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Guild, type User } from './api';
import { Avatar, hueOf } from './app';
import { Icon } from './icons';
import * as store from './store';

/** Invite links end in `#invite=CODE`. Browsers do not send that part, so it stays out of logs. */
export const INVITE = '#invite=';
export const invitedWith = () =>
  location.hash.startsWith(INVITE) ? location.hash.slice(INVITE.length) : '';
/** People may paste the whole link instead of the code. */
export const codeIn = (text: string) => text.split(INVITE).pop()!;

/** The invite to fill in while the dialog for adding a guild is open, otherwise null. */
const adding = signal<string | null>(null);

export function GuildRail() {
  const channels = store.channels.value;
  return (
    <nav class="guilds" aria-label="Guilds">
      <ul>
        {store.guilds.value.map((g) => {
          const unread = channels.some((c) => c.guild_id === g.id && store.unread.value.has(c.id));
          return (
            <li key={g.id}>
              <button
                class={`guild ${unread ? 'unread' : ''}`}
                style={{ '--hue': String(hueOf(g.name)) }}
                aria-label={g.name}
                title={g.name}
                aria-current={g.id === store.guild.value?.id ? 'true' : undefined}
                onClick={() => store.selectGuild(g.id)}
              >
                {initials(g.name)}
              </button>
            </li>
          );
        })}
      </ul>
      <button
        class="guild add"
        aria-label="Add a guild"
        title="Add a guild"
        onClick={() => (adding.value = '')}
      >
        <Icon name="plus" />
      </button>
      <AddGuild />
    </nav>
  );
}

function initials(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => [...word][0]!.toUpperCase())
    .join('');
}

/** Creating a guild or joining one. Also opens by itself for people who follow an invite link. */
function AddGuild() {
  const dialog = useRef<HTMLDialogElement>(null);
  const error = useSignal('');
  const busy = useSignal(false);
  const invite = adding.value;

  useEffect(() => {
    const followLink = () => {
      if (!invitedWith()) return;
      adding.value = invitedWith();
      history.replaceState(null, '', location.pathname);
    };
    followLink();
    window.addEventListener('hashchange', followLink);
    return () => {
      window.removeEventListener('hashchange', followLink);
      adding.value = null;
    };
  }, []);

  useEffect(() => {
    if (invite === null) return dialog.current!.close();
    error.value = '';
    if (!dialog.current!.open) dialog.current!.showModal();
  }, [invite]);

  async function submit(e: SubmitEvent, action: (input: string) => Promise<void>) {
    e.preventDefault();
    const input = String(new FormData(e.currentTarget as HTMLFormElement).get('input'));
    error.value = '';
    busy.value = true;
    try {
      await action(input);
      adding.value = null;
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }

  return (
    <dialog ref={dialog} aria-label="Add a guild" onClose={() => (adding.value = null)}>
      {invite !== null && (
        <div class="forms">
          <form onSubmit={(e) => submit(e, (input) => store.joinGuild(codeIn(input)))}>
            <h1>Join a guild</h1>
            <label>
              Invite
              <input name="input" autocomplete="off" key={invite} defaultValue={invite} required />
              <small>The link or code you were sent</small>
            </label>
            <button class="primary" disabled={busy.value}>
              Join
            </button>
          </form>
          {!invite && (
            <form onSubmit={(e) => submit(e, store.createGuild)}>
              <h1>Create a guild</h1>
              <label>
                Guild name
                <input name="input" autocomplete="off" maxLength={40} required />
              </label>
              <button class="primary" disabled={busy.value}>
                Create
              </button>
            </form>
          )}
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <button class="link" onClick={() => (adding.value = null)}>
            Cancel
          </button>
        </div>
      )}
    </dialog>
  );
}

/** For people who left all their guilds. */
export function NoGuild() {
  return (
    <div class="empty">
      <p>You are not in a guild. Create one, or join one with an invite.</p>
      <button class="primary" onClick={() => (adding.value = '')}>
        Create or join
      </button>
    </div>
  );
}

/** The name of the open guild. Opens its members and settings. */
export function GuildHeader({ guild }: { guild: Guild }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const members = useSignal<User[]>([]);
  const error = useSignal('');

  async function open() {
    error.value = '';
    members.value = [];
    dialog.current?.showModal();
    try {
      members.value = await api.members(guild.id);
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  async function rename(e: SubmitEvent) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget as HTMLFormElement).get('name'));
    error.value = '';
    try {
      await api.renameGuild(guild.id, name);
      dialog.current?.close();
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  async function leave() {
    const alone = members.value.length === 1;
    const warning = alone
      ? `You are the only one in ${guild.name}. If you leave, nobody can open it any more. Leave?`
      : `Leave ${guild.name}? You need a new invite to come back.`;
    if (!confirm(warning)) return;
    dialog.current?.close();
    await store.leaveGuild(guild.id);
  }

  return (
    <>
      <button class="guild-name" aria-label={`Guild: ${guild.name}`} title="Members and settings" onClick={open}>
        <span class="name">{guild.name}</span>
        <Icon name="chevron" />
      </button>
      <dialog ref={dialog} aria-label="Guild">
        <form onSubmit={rename}>
          <h1>{guild.name}</h1>
          <label>
            Guild name
            <input
              name="name"
              autocomplete="off"
              maxLength={40}
              key={guild.name}
              defaultValue={guild.name}
              required
            />
          </label>
          <button class="primary">Rename</button>
          <section>
            <h2>Members{members.value.length > 0 && ` (${members.value.length})`}</h2>
            <ul class="members">
              {members.value.map((m) => (
                <li key={m.id}>
                  <Avatar name={m.name} />
                  <span class="name">{m.name}</span>
                </li>
              ))}
            </ul>
          </section>
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <button type="button" class="link" onClick={() => dialog.current?.close()}>
            Close
          </button>
          <button type="button" class="link error" disabled={!members.value.length} onClick={leave}>
            Leave guild
          </button>
        </form>
      </dialog>
    </>
  );
}

export function Invite({ guild }: { guild: Guild }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const link = useSignal('');

  async function create() {
    await store.attempt(async () => {
      const { code } = await api.invite(guild.id);
      link.value = `${location.origin}/${INVITE}${code}`;
    });
  }

  async function copy() {
    field.current?.select();
    try {
      await navigator.clipboard.writeText(link.value);
      store.notify('Invite link copied');
    } catch {
      store.notify('Copy the selected link yourself; the browser did not allow it');
    }
  }

  return (
    <>
      <button class="link" onClick={() => dialog.current?.showModal()}>
        Invite
      </button>
      <dialog ref={dialog} aria-label="Invite" onClose={() => (link.value = '')}>
        <form method="dialog">
          <h1>Invite someone to {guild.name}</h1>
          <p>
            A link lets one person into this guild, with a new account or the one they have. It works for 7
            days.
          </p>
          {link.value ? (
            <>
              <label>
                Invite link
                <input ref={field} value={link.value} readOnly />
              </label>
              <button type="button" class="primary" onClick={copy}>
                Copy link
              </button>
            </>
          ) : (
            <button type="button" class="primary" onClick={create}>
              Create link
            </button>
          )}
          <button class="link">Close</button>
        </form>
      </dialog>
    </>
  );
}
