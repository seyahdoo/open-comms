// What people may do in a guild: everyone, and those in its groups.

import { useSignal } from '@preact/signals';
import { api, type Group, type Guild, type Permission, type User } from './api';
import { Avatar } from './profile';
import * as store from './store';

const PERMISSIONS: [Permission, string][] = [
  ['write', 'Write messages'],
  ['voice', 'Join calls'],
  ['pin', 'Pin messages'],
  ['mention_everyone', 'Mention everyone'],
  ['invite', 'Invite people'],
  ['delete_messages', 'Delete other people’s messages'],
  ['manage_channels', 'Add, change and delete channels'],
  ['remove_people', 'Remove members'],
  ['manage_guild', 'Rename the guild, cancel open invites'],
];

interface Props {
  guild: Guild;
  members: User[];
  /** Runs an action and shows its error, if any. */
  run: (action: () => Promise<void>) => Promise<void>;
}

/** For the owner and admins, who can do everything themselves. */
export function Groups({ guild, members, run }: Props) {
  /** The id of the group whose settings are showing. */
  const open = useSignal<string | null>(null);

  function add(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const name = String(new FormData(form).get('group'));
    void run(async () => {
      open.value = (await api.createGroup(guild.id, name)).id;
      form.reset();
    });
  }

  function toggle(id: string) {
    open.value = open.value === id ? null : id;
  }

  return (
    <section class="groups">
      <h2>Permissions</h2>
      <p>
        <small>
          People can do what everyone may, plus what their groups may. The owner and admins can do
          everything.
        </small>
      </p>
      <ul>
        <li>
          <GroupButton name="Everyone" open={open.value === EVERYONE} onClick={() => toggle(EVERYONE)} />
          {open.value === EVERYONE && (
            <PermissionChoices
              chosen={guild.everyone}
              onChange={(everyone) => run(() => api.updateGuild(guild.id, { everyone }))}
            />
          )}
        </li>
        {guild.groups.map((group) => (
          <li key={group.id}>
            <GroupButton
              name={group.name}
              count={group.member_ids.length}
              open={open.value === group.id}
              onClick={() => toggle(group.id)}
            />
            {open.value === group.id && (
              <GroupDetails guild={guild} group={group} members={members} run={run} />
            )}
          </li>
        ))}
      </ul>
      <form class="inline-form" onSubmit={add}>
        <input
          name="group"
          aria-label="New group"
          placeholder="New group"
          autocomplete="off"
          maxLength={40}
          required
        />
        <button class="primary">Add group</button>
      </form>
    </section>
  );
}

/** Stands for the id of a group. */
const EVERYONE = 'everyone';

function GroupButton(props: { name: string; count?: number; open: boolean; onClick: () => void }) {
  const { name, count, open, onClick } = props;
  return (
    <button class="group-button" aria-label={`Group: ${name}`} aria-expanded={open} onClick={onClick}>
      <span class="name">{name}</span>
      {count !== undefined && (
        <small>
          {count} {count === 1 ? 'member' : 'members'}
        </small>
      )}
      <span class="link">{open ? 'Done' : 'Edit'}</span>
    </button>
  );
}

function GroupDetails({ guild, group, members, run }: Props & { group: Group }) {
  function rename(e: SubmitEvent) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget as HTMLFormElement).get('name'));
    void run(() => api.updateGroup(guild.id, group.id, { name }));
  }

  function remove() {
    if (!confirm(`Delete the group ${group.name}? Its members lose what it allows them.`)) return;
    void run(() => api.deleteGroup(guild.id, group.id));
  }

  return (
    <div class="group-details">
      <form class="inline-form" onSubmit={rename}>
        <input
          name="name"
          aria-label="Group name"
          autocomplete="off"
          maxLength={40}
          key={group.name}
          defaultValue={group.name}
          required
        />
        <button class="primary">Save name</button>
      </form>
      <h3>May also</h3>
      <PermissionChoices
        chosen={group.permissions}
        implied={guild.everyone}
        onChange={(permissions) => run(() => api.updateGroup(guild.id, group.id, { permissions }))}
      />
      <h3>Members</h3>
      <div class="choices" role="group" aria-label={`Members of ${group.name}`}>
        {members.map((m) => (
          <label class="choice" key={m.id}>
            <input
              type="checkbox"
              checked={group.member_ids.includes(m.id)}
              onChange={(e) => {
                const box = e.currentTarget;
                const wanted = box.checked;
                void run(async () => {
                  try {
                    await api.setInGroup(guild.id, group.id, m.id, wanted);
                  } catch (e) {
                    box.checked = !wanted;
                    throw e;
                  }
                });
              }}
            />
            <Avatar name={m.name} />
            <span class="name">{m.name}</span>
          </label>
        ))}
      </div>
      <button class="link error" onClick={remove}>
        Delete group
      </button>
    </div>
  );
}

interface ChoicesProps {
  chosen: Permission[];
  /** What everyone may anyway. */
  implied?: Permission[];
  onChange: (chosen: Permission[]) => Promise<void>;
}

function PermissionChoices({ chosen, implied = [], onChange }: ChoicesProps) {
  const busy = useSignal(false);
  /** What was just chosen, until the server has shown the change to everyone. */
  const wanted = useSignal<Permission[] | null>(null);
  const shown = wanted.value ?? chosen;

  async function change(permission: Permission, on: boolean) {
    const next = shown.filter((p) => p !== permission);
    if (on) next.push(permission);
    wanted.value = next;
    // One at a time, because each change sends the whole list.
    busy.value = true;
    await onChange(next);
    busy.value = false;
    wanted.value = null;
  }

  return (
    <div class="permissions">
      {PERMISSIONS.map(([permission, label]) => (
        <label class="choice" key={permission}>
          <input
            type="checkbox"
            disabled={busy.value}
            checked={shown.includes(permission)}
            onChange={(e) => void change(permission, e.currentTarget.checked)}
          />
          <span>
            {label}
            {implied.includes(permission) && <small> (everyone may)</small>}
          </span>
        </label>
      ))}
    </div>
  );
}

/** The groups that someone is in, next to their name. */
export function GroupNames({ guild, member }: { guild: Guild; member: string }) {
  const own = guild.groups.filter((g) => g.member_ids.includes(member));
  if (!own.length) return null;
  return <small class="group-names">{own.map((g) => g.name).join(', ')}</small>;
}

/** Whether we may remove someone else from a guild. The server checks it again. */
export function canRemove(guild: Guild, member: string): boolean {
  const me = store.me.value?.id;
  if (member === me || !store.allows(guild, me, 'remove_people')) return false;
  const role = store.roleIn(guild, me);
  if (role === 'owner') return true;
  if (store.roleIn(guild, member) !== 'member') return false;
  return role === 'admin' || !store.allows(guild, member, 'remove_people');
}
