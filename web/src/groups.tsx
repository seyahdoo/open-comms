// What people may do in a guild: everyone, and those in its groups.

import { useSignal } from '@preact/signals';
import { api, type Channel, type Group, GROUP_COLORS, type GroupColor, type Guild, type Permission, type Rule, type User } from './api';
import { ask } from './confirm';
import { Icon } from './icons';
import { Avatar } from './profile';
import * as store from './store';

const PERMISSIONS: [Permission, string][] = [
  ['write', 'Write messages'],
  ['voice', 'Join calls'],
  ['pin', 'Pin messages'],
  ['mention_everyone', 'Mention everyone and groups'],
  ['invite', 'Invite people'],
  ['delete_messages', 'Delete other people’s messages'],
  ['manage_channels', 'Add, change and delete channels'],
  ['remove_people', 'Remove members'],
  ['ban_people', 'Ban members'],
  ['time_out', 'Time members out'],
  ['manage_emoji', 'Add and delete emoji, stickers and sounds'],
  ['manage_calls', 'Mute, move and disconnect people in calls'],
  ['manage_guild', 'Rename the guild, choose its icon, cancel open invites'],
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
              color={group.color}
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

function GroupButton(props: { name: string; color?: string; count?: number; open: boolean; onClick: () => void }) {
  const { name, color = '', count, open, onClick } = props;
  return (
    <button class="group-button" aria-label={`Group: ${name}`} aria-expanded={open} onClick={onClick}>
      <span class={`name ${store.tint(color)}`}>{name}</span>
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

  async function remove() {
    const question = `Delete the group ${group.name}? Its members lose what it allows them.`;
    if (!(await ask(question, 'Delete'))) return;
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
      <h3>Colour of its members’ names</h3>
      <ColorChoice
        chosen={group.color}
        onChange={(color) => run(() => api.updateGroup(guild.id, group.id, { color }))}
      />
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
            <span class="name">{store.calledIn(guild, m.id, m.name)}</span>
          </label>
        ))}
      </div>
      <button class="link error" onClick={remove}>
        Delete group
      </button>
    </div>
  );
}

function ColorChoice(props: { chosen: GroupColor | ''; onChange: (color: GroupColor | '') => void }) {
  return (
    <div class="colors" role="group" aria-label="Colour">
      {(['', ...GROUP_COLORS] as const).map((color) => {
        const name = color ? color[0]!.toUpperCase() + color.slice(1) : 'None';
        return (
          <button
            key={color}
            class={store.tint(color)}
            aria-label={name}
            title={name}
            aria-pressed={color === props.chosen}
            onClick={() => props.onChange(color)}
          >
            {color === props.chosen && <Icon name="check" />}
          </button>
        );
      })}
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

/** What can be chosen for a single channel. */
const IN_CHANNEL: Record<'text' | 'voice', [Permission, string][]> = {
  text: [
    ['view', 'Who sees this channel'],
    ['write', 'Who may write messages'],
    ['pin', 'Who may pin messages'],
    ['mention_everyone', 'Who may mention everyone and groups'],
    ['delete_messages', 'Who may delete other people’s messages'],
  ],
  voice: [
    ['view', 'Who sees this channel'],
    ['voice', 'Who may join calls'],
  ],
};

/** Where a channel differs from its guild. Only for the owner and admins. */
export function ChannelRules({ channel, run }: { channel: Channel; run: Props['run'] }) {
  const guild = store.guilds.value.find((g) => g.id === channel.guild_id);
  if (!guild || channel.kind === 'direct' || channel.kind === 'group') return null;
  if (store.roleIn(guild, store.me.value?.id) === 'member') return null;

  function change(permission: Permission, rule: Rule | null) {
    const rules = channel.rules.filter((r) => r.permission !== permission);
    if (rule) rules.push(rule);
    return run(() => api.setRules(channel.id, known(guild!, rules)));
  }

  return (
    <section class="groups">
      <h2>Permissions</h2>
      <p>
        <small>The owner and admins can always do everything in the channels they see.</small>
      </p>
      {IN_CHANNEL[channel.kind === 'voice' ? 'voice' : 'text'].map(([permission, label]) => (
        <RuleChoice
          key={permission}
          label={label}
          guild={guild}
          permission={permission}
          rule={channel.rules.find((r) => r.permission === permission)}
          onChange={(rule) => change(permission, rule)}
        />
      ))}
    </section>
  );
}

/** Without groups that have been deleted in the meantime. */
function known(guild: Guild, rules: Rule[]): Rule[] {
  const exists = (id: string) => guild.groups.some((g) => g.id === id);
  return rules.map((r) => ({ ...r, group_ids: r.group_ids.filter(exists) }));
}

interface RuleProps {
  label: string;
  guild: Guild;
  permission: Permission;
  rule: Rule | undefined;
  onChange: (rule: Rule | null) => Promise<void>;
}

function RuleChoice({ label, guild, permission, rule: current, onChange }: RuleProps) {
  const busy = useSignal(false);
  /** What was just chosen, until the server has shown the change to everyone. */
  const wanted = useSignal<Rule | null>(null);
  const rule = busy.value ? wanted.value : current;
  const viewing = permission === 'view';
  const usual = viewing ? 'everyone' : 'guild';
  const chosen = !rule ? usual : rule.everyone ? 'everyone' : 'groups';
  const none = !guild.groups.some((g) => rule?.group_ids.includes(g.id));

  async function change(next: Rule | null) {
    wanted.value = next;
    busy.value = true;
    await onChange(next);
    busy.value = false;
  }

  function toggle(group: string, on: boolean) {
    const others = rule!.group_ids.filter((id) => id !== group);
    void change({ ...rule!, group_ids: on ? [...others, group] : others });
  }

  return (
    <div class="rule">
      <label>
        {label}
        <select
          value={chosen}
          disabled={busy.value}
          onChange={(e) => {
            const who = e.currentTarget.value;
            const next = { permission, everyone: who === 'everyone', group_ids: [], admins: true };
            void change(who === usual ? null : next);
          }}
        >
          {!viewing && <option value="guild">Same as in the guild</option>}
          <option value="everyone">{viewing ? 'Everyone in the guild' : 'Everyone'}</option>
          <option value="groups">Only some groups</option>
        </select>
      </label>
      {chosen === 'groups' && (
        <div class="permissions" role="group" aria-label={label}>
          {viewing && (
            <label class="choice">
              <input
                type="checkbox"
                disabled={busy.value || none}
                checked={rule!.admins || none}
                onChange={(e) => void change({ ...rule!, admins: e.currentTarget.checked })}
              />
              <span>Owner and admins</span>
            </label>
          )}
          {guild.groups.map((g) => (
            <label class="choice" key={g.id}>
              <input
                type="checkbox"
                disabled={busy.value}
                checked={rule!.group_ids.includes(g.id)}
                onChange={(e) => toggle(g.id, e.currentTarget.checked)}
              />
              <span class="name">{g.name}</span>
            </label>
          ))}
          {none && (
            <small>
              For now, only the owner and admins.
              {!guild.groups.length && ' You can make groups in the guild’s window.'}
            </small>
          )}
        </div>
      )}
    </div>
  );
}

/** The groups that someone is in, next to their name. */
export function GroupNames({ guild, member }: { guild: Guild; member: string }) {
  const own = guild.groups.filter((g) => g.member_ids.includes(member));
  if (!own.length) return null;
  return <small class="group-names">
      {own.map((g, i) => (
        <span key={g.id}>
          {i > 0 && ', '}
          <span class={store.tint(g.color)}>{g.name}</span>
        </span>
      ))}
    </small>;
}
