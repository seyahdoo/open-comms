// Keeping order in a guild: what can be done about people and channels, and what was done.

import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Ban, type Channel, type Guild, type LogEntry, type Role, type User } from './api';
import { ask, ConfirmInputs, confirmationIn, Problem, useAction, useSecurity } from './confirm';
import { when } from './later';
import * as store from './store';

type Run = (action: () => Promise<void>) => Promise<void>;

/** What can be chosen for slow mode, in seconds. */
export const SLOW = [0, 5, 10, 30, 60, 5 * 60, 15 * 60, 60 * 60, 6 * 60 * 60];

/** What can be chosen for a timeout, in minutes. */
const TIMEOUTS = [5, 60, 24 * 60, 7 * 24 * 60, 28 * 24 * 60];

export function duration(seconds: number): string {
  const units: [number, string][] = [
    [24 * 60 * 60, 'day'],
    [60 * 60, 'hour'],
    [60, 'minute'],
    [1, 'second'],
  ];
  const [length, unit] = units.find(([length]) => seconds % length === 0)!;
  const number = seconds / length;
  return number === 1 ? unit : `${number} ${unit}s`;
}

/** Why we can only read in a channel. */
export function whyNot(channel: Channel, otherwise: string): string {
  if (channel.archived) {
    return `This channel is archived.${channel.kind !== 'voice' ? ' You can still read it.' : ''}`;
  }
  const until = store.timedOut(store.guildOf(channel), store.me.value?.id);
  if (until) return `You are timed out in this guild until ${when(new Date(until))}.`;
  const partner = store.partnerIn(channel);
  if (partner && store.blocked.value.has(partner.id)) return `You have blocked ${partner.name}.`;
  return otherwise;
}

/** Below the input, while we cannot write as often as we like. */
export function SlowMode({ channel }: { channel: Channel }) {
  const tick = useSignal(0);
  const slow = store.isSlow(channel) && store.may(channel, 'write');
  const left = slow && tick.value >= 0 ? store.slowLeft(channel) : 0;

  useEffect(() => {
    if (!left) return;
    const timer = setTimeout(() => tick.value++, 1000);
    return () => clearTimeout(timer);
  }, [left, tick.value]);

  if (!slow) return null;
  return (
    <p class="slow">
      Slow mode: one message every {duration(channel.slow_seconds)}.
      {left > 0 && ` You can write again in ${left < 100 ? `${left} s` : `${Math.ceil(left / 60)} min`}.`}
    </p>
  );
}

const MODERATORS = ['remove_people', 'ban_people', 'time_out', 'manage_calls'] as const;

/** What we may do to someone else in a guild. The server checks it again. */
export function powersOver(guild: Guild, member: string) {
  const me = store.me.value?.id;
  const role = store.roleIn(guild, me);
  const theirs = store.roleIn(guild, member);
  const above =
    member !== me &&
    (role === 'owner' ||
      (theirs === 'member' &&
        (role === 'admin' || !MODERATORS.some((what) => store.allows(guild, member, what)))));
  return {
    role: above && role === 'owner',
    nickname: above && role !== 'member',
    timeOut: above && theirs === 'member' && store.allows(guild, me, 'time_out'),
    remove: above && store.allows(guild, me, 'remove_people'),
    ban: above && store.allows(guild, me, 'ban_people'),
    calls: above && store.allows(guild, me, 'manage_calls'),
  };
}

interface MemberProps {
  guild: Guild;
  member: User;
  powers: ReturnType<typeof powersOver>;
  run: Run;
  /** Loads the list of members again. */
  reload: () => Promise<void>;
}

/** Below a member in the guild's window. */
export function MemberActions({ guild, member, powers, run, reload }: MemberProps) {
  const reason = useRef<HTMLInputElement>(null);
  const isAdmin = store.roleIn(guild, member.id) === 'admin';
  const isOut = !!store.timedOut(guild, member.id);

  async function setRole(next: Role) {
    const question = `Make ${member.name} the owner? You become an admin.`;
    if (next === 'owner' && !(await ask(question, 'Make owner'))) return;
    void run(() => api.setRole(guild.id, member.id, next));
  }

  function timeOut(minutes: number) {
    void run(async () => {
      await api.timeOut(guild.id, member.id, minutes, reason.current!.value);
      reason.current!.value = '';
    });
  }

  async function remove() {
    if (!(await ask(`Remove ${member.name} from ${guild.name}?`, 'Remove'))) return;
    void run(async () => {
      await api.removeMember(guild.id, member.id, reason.current!.value);
      await reload();
    });
  }

  async function ban() {
    const question = `Ban ${member.name} from ${guild.name}? They cannot come back until you lift the ban.`;
    if (!(await ask(question, 'Ban'))) return;
    void run(async () => {
      await api.ban(guild.id, member.id, reason.current!.value);
      await reload();
    });
  }

  return (
    <div class="member-actions">
      {powers.nickname && <NicknameForm guild={guild} member={member} run={run} />}
      {powers.role && (
        <>
          <button class="link" onClick={() => setRole(isAdmin ? 'member' : 'admin')}>
            {isAdmin ? 'Remove as admin' : 'Make admin'}
          </button>
          <button class="link" onClick={() => setRole('owner')}>
            Make owner
          </button>
        </>
      )}
      {(powers.timeOut || powers.remove || powers.ban) && (
        <input
          ref={reason}
          aria-label="Reason"
          placeholder="Reason, for the log (optional)"
          autocomplete="off"
          maxLength={200}
        />
      )}
      {powers.timeOut && (
        <select
          aria-label={`Time ${member.name} out`}
          value=""
          onChange={(e) => {
            const minutes = Number(e.currentTarget.value);
            e.currentTarget.value = '';
            timeOut(minutes);
          }}
        >
          <option value="" disabled>
            Time out for…
          </option>
          {TIMEOUTS.map((minutes) => (
            <option key={minutes} value={minutes}>
              {duration(minutes * 60).replace(/^(?=[a-z])/, '1 ')}
            </option>
          ))}
        </select>
      )}
      {powers.timeOut && isOut && (
        <button class="link" onClick={() => run(() => api.endTimeout(guild.id, member.id))}>
          End timeout
        </button>
      )}
      {powers.remove && (
        <button class="link error" onClick={remove}>
          Remove from guild
        </button>
      )}
      {powers.ban && (
        <button class="link error" onClick={ban}>
          Ban
        </button>
      )}
    </div>
  );
}

export function TimedOut({ guild, member }: { guild: Guild; member: string }) {
  const until = store.timedOut(guild, member);
  if (!until) return null;
  return <small class="error">Timed out until {when(new Date(until))}</small>;
}

export function NicknameForm({ guild, member, run }: { guild: Guild; member: User; run: Run }) {
  const now = guild.nicknames.find((n) => n.user_id === member.id)?.name ?? '';

  function submit(e: SubmitEvent) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget as HTMLFormElement).get('nickname'));
    void run(() => api.setNickname(guild.id, member.id, name));
  }

  return (
    <form class="inline-form" onSubmit={submit}>
      <input
        name="nickname"
        aria-label={`Nickname of ${member.name}`}
        placeholder={`${member.name} (no nickname)`}
        autocomplete="off"
        maxLength={32}
        key={now}
        defaultValue={now}
      />
      <button class="primary">Save nickname</button>
    </form>
  );
}

const moment = (at: number) =>
  new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

export function Bans({ guild, run }: { guild: Guild; run: Run }) {
  const bans = useSignal<Ban[] | null>(null);
  const load = async () => void (bans.value = await api.bans(guild.id));
  useEffect(() => void run(load), []);

  function lift(ban: Ban) {
    void run(async () => {
      await api.unban(guild.id, ban.user_id);
      await load();
    });
  }

  return (
    <>
      {bans.value?.length === 0 && <small>Nobody is banned.</small>}
      <ul class="devices">
        {bans.value?.map((ban) => (
          <li key={ban.user_id}>
            <div>
              <span>{ban.name}</span>
              <small>
                By {ban.by}, {moment(ban.at)}
              </small>
              {ban.reason && <small>{ban.reason}</small>}
            </div>
            <button class="link" aria-label={`Lift the ban of ${ban.name}`} onClick={() => lift(ban)}>
              Lift ban
            </button>
          </li>
        ))}
      </ul>
      <small>After lifting a ban, they still need a new invite.</small>
    </>
  );
}

/** What was done in a guild. */
export function Log({ guild, run }: { guild: Guild; run: Run }) {
  const entries = useSignal<LogEntry[] | null>(null);
  const hasMore = useSignal(false);
  const busy = useSignal(false);

  async function load(before?: string) {
    busy.value = true;
    await run(async () => {
      const page = await api.log(guild.id, before);
      entries.value = [...(before ? (entries.value ?? []) : []), ...page.entries];
      hasMore.value = page.has_more;
    });
    busy.value = false;
  }
  useEffect(() => void load(), []);

  return (
    <>
      <small>What was done in the last 90 days. Only the owner and admins see this.</small>
      {entries.value?.length === 0 && <p>Nothing yet.</p>}
      <ul class="log">
        {entries.value?.map((entry) => (
          <li key={entry.id}>
            <span>
              <strong>{entry.by}</strong> {entry.what}
            </span>
            {entry.reason && <span>“{entry.reason}”</span>}
            <small>{moment(entry.at)}</small>
          </li>
        ))}
      </ul>
      {hasMore.value && (
        <button class="link" disabled={busy.value} onClick={() => load(entries.value!.at(-1)!.id)}>
          Show older ones
        </button>
      )}
    </>
  );
}

export function DeleteGuild({ guild, onDone }: { guild: Guild; onDone: () => void }) {
  const { error, busy, run } = useAction();
  const security = useSecurity(run);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    const confirmation = confirmationIn(new FormData(e.currentTarget as HTMLFormElement));
    if (!(await ask(`Delete ${guild.name} for everyone, for good?`, 'Delete guild'))) return;
    void run(async () => {
      await api.deleteGuild(guild.id, confirmation);
      onDone();
    });
  }

  if (!security.value) return <Problem text={error.value} />;
  return (
    <form onSubmit={submit}>
      <p>
        This deletes {guild.name} for everyone in it, with all channels, messages and files. It cannot be
        undone.
      </p>
      <ConfirmInputs security={security.value} label="Current password" />
      <Problem text={error.value} />
      <button class="primary danger" disabled={busy.value}>
        Delete guild
      </button>
    </form>
  );
}
