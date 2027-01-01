// The list of guilds, and everything that is about a guild as a whole.

import { signal, useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Guild, type User } from './api';
import { ask, Problem, Section } from './confirm';
import { DirectButton } from './direct';
import { GuildEmoji, GuildStickers } from './emoji';
import { GroupNames, Groups } from './groups';
import { Icon } from './icons';
import { PageTop } from './menu';
import { InboxButton } from './inbox';
import { PingCount } from './mention';
import { Bans, DeleteGuild, Log, MemberActions, NicknameForm, powersOver, TimedOut } from './moderation';
import { showPerson } from './person';
import { Avatar, hueOf, makeSquare } from './profile';
import { ManageChannels } from './sections';
import { GuildSounds } from './soundboard';
import { StatusSigns } from './status';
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
      <InboxButton />
      <DirectButton />
      <ul>
        {store.guilds.value.map((g) => {
          const own = channels.filter((c) => c.guild_id === g.id);
          const unread = own.some((c) => store.unread.value.has(c.id));
          const pings = own.reduce((sum, c) => sum + (store.pings.value.get(c.id) ?? 0), 0);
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
                <GuildIcon guild={g} />
                <PingCount count={pings} />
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

/** The icon of a guild, or its initials. The name is always next to it or on the button. */
function GuildIcon({ guild }: { guild: Guild }) {
  if (!guild.icon) return <span aria-hidden="true">{initials(guild.name)}</span>;
  return <img class="guild-icon" src={`/api/emoji/${guild.icon}`} alt="" draggable={false} />;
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
      history.replaceState(history.state, '', location.pathname);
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

interface IconChoiceProps {
  guild: Guild;
  run: (action: () => Promise<void>) => Promise<void>;
}

/** Lets those who may change the guild choose its icon. */
function IconChoice({ guild, run }: IconChoiceProps) {
  const input = useRef<HTMLInputElement>(null);
  const busy = useSignal(false);

  async function change(action: () => Promise<void>) {
    busy.value = true;
    await run(action);
    busy.value = false;
  }

  return (
    <div class="row">
      <button class="link" disabled={busy.value} onClick={() => input.current?.click()}>
        {guild.icon ? 'Change icon' : 'Add an icon'}
      </button>
      {guild.icon && (
        <button class="link" disabled={busy.value} onClick={() => change(() => api.removeGuildIcon(guild.id))}>
          Remove icon
        </button>
      )}
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label="Icon of the guild"
        hidden
        onChange={(e) => {
          const file = e.currentTarget.files![0];
          e.currentTarget.value = '';
          if (file) void change(async () => api.setGuildIcon(guild.id, await makeSquare(file, 192, 'image/png')));
        }}
      />
    </div>
  );
}

/** The name of the open guild. Opens its members and settings. */
export function GuildHeader({ guild }: { guild: Guild }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const members = useSignal<User[]>([]);
  const invites = useSignal(0);
  /** The member whose actions are showing. */
  const chosen = useSignal<string | null>(null);
  /** The title of the section that is open. */
  const openSection = useSignal<string | null>(null);
  const error = useSignal('');
  const me = store.me.value!.id;
  const role = store.roleIn(guild, me);
  const managing = role !== 'member';
  const canRename = store.allows(guild, me, 'manage_guild');

  async function run(action: () => Promise<void>) {
    error.value = '';
    try {
      await action();
    } catch (e) {
      error.value = (e as Error).message;
    }
  }

  async function load() {
    members.value = await api.guildMembers(guild.id);
    if (canRename) invites.value = (await api.openInvites(guild.id)).count;
  }

  function open() {
    chosen.value = null;
    openSection.value = null;
    dialog.current?.showModal();
    void run(load);
  }

  function rename(e: SubmitEvent) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget as HTMLFormElement).get('name'));
    void run(() => api.updateGuild(guild.id, { name }));
  }

  function write(member: User) {
    void run(async () => {
      await store.openChat([member.id]);
      dialog.current?.close();
    });
  }

  const section = (title: string, content: () => ComponentChildren) => (
    <Section
      title={title}
      open={openSection.value === title}
      onToggle={(on) => (openSection.value = on ? title : null)}
    >
      {() => (
        <>
          {content()}
          {/* The other place for it is on the page below. */}
          {store.phone.value && <Problem text={error.value} />}
        </>
      )}
    </Section>
  );

  async function leave() {
    const alone = members.value.length === 1;
    if (role === 'owner' && !alone) {
      error.value = 'Make someone else the owner before you leave';
      return;
    }
    const warning = alone
      ? `You are the only one in ${guild.name}. If you leave, nobody can open it any more, but its messages stay on the server. To delete them too, delete the guild instead. Leave?`
      : `Leave ${guild.name}? You need a new invite to come back.`;
    if (!(await ask(warning, 'Leave'))) return;
    dialog.current?.close();
    await store.leaveGuild(guild.id);
  }

  return (
    <>
      <button class="guild-name" aria-label={`Guild: ${guild.name}`} title="Members and settings" onClick={open}>
        <span class="name">{guild.name}</span>
        <Icon name="chevron" />
      </button>
      <dialog class="page" ref={dialog} aria-label="Guild">
        <PageTop title="Guild" />
        <div class="forms guild-settings">
          <section class="picture-choice">
            <span class="guild-sign">
              <GuildIcon guild={guild} />
            </span>
            <div>
              <h1>{guild.name}</h1>
              {canRename && <IconChoice guild={guild} run={run} />}
            </div>
          </section>
          {canRename && (
            <form onSubmit={rename}>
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
              {invites.value > 0 && (
                <p>
                  {invites.value} open {invites.value === 1 ? 'invite' : 'invites'}{' '}
                  <button
                    type="button"
                    class="link"
                    onClick={() =>
                      run(async () => {
                        await api.cancelInvites(guild.id);
                        invites.value = 0;
                      })
                    }
                  >
                    Cancel open invites
                  </button>
                </p>
              )}
            </form>
          )}
          <section>
            <h2>Members{members.value.length > 0 && ` (${members.value.length})`}</h2>
            <ul class="members">
              {members.value.map((m) => {
                const theirs = store.roleIn(guild, m.id);
                const powers = powersOver(guild, m.id);
                const canChange = Object.values(powers).some(Boolean);
                const called = store.calledIn(guild, m.id, m.name);
                return (
                  <li key={m.id}>
                    <Avatar name={m.name} presence />
                    <span class="name" title={m.name}>
                      <button
                        class={`person-name ${store.tint(store.colorIn(guild, m.id))}`}
                        onClick={() => showPerson(m, guild)}
                      >
                        {called}
                      </button>
                      {called !== m.name && <small> {m.name}</small>}
                    </span>
                    <TimedOut guild={guild} member={m.id} />
                    <StatusSigns name={m.name} text />
                    <GroupNames guild={guild} member={m.id} />
                    {theirs !== 'member' && <small>{theirs === 'owner' ? 'Owner' : 'Admin'}</small>}
                    {m.id !== me && (
                      <button class="link" aria-label={`Message ${m.name}`} onClick={() => write(m)}>
                        Message
                      </button>
                    )}
                    {canChange && (
                      <button
                        class="link"
                        aria-label={`Manage ${m.name}`}
                        aria-expanded={chosen.value === m.id}
                        onClick={() => (chosen.value = chosen.value === m.id ? null : m.id)}
                      >
                        Manage
                      </button>
                    )}
                    {canChange && chosen.value === m.id && (
                      <MemberActions guild={guild} member={m} powers={powers} run={run} reload={load} />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
          <ManageChannels guild={guild} run={run} onAdded={() => dialog.current?.close()} />
          <GuildEmoji guild={guild} run={run} />
          <GuildStickers guild={guild} run={run} />
          <GuildSounds guild={guild} run={run} />
          {managing && <Groups guild={guild} members={members.value} run={run} />}
          <div class="account-settings">
            {section('Your nickname here', () => (
              <NicknameForm guild={guild} member={store.me.value!} run={run} />
            ))}
            {store.allows(guild, me, 'ban_people') &&
              section('Banned people', () => (
                <Bans guild={guild} run={run} />
              ))}
            {managing &&
              section('Log', () => (
                <Log guild={guild} run={run} />
              ))}
            {role === 'owner' &&
              section('Delete guild', () => (
                <DeleteGuild guild={guild} onDone={() => dialog.current?.close()} />
              ))}
          </div>
          {error.value && (
            <p class="error" role="alert">
              {error.value}
            </p>
          )}
          <div class="dialog-end">
            <button class="link error" disabled={!members.value.length} onClick={leave}>
              Leave guild
            </button>
            <button class="link close" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </div>
        </div>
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
