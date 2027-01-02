import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import type { Channel, Message, NewMessage, SentFile } from './api';
import { BlockedRow } from './block';
import { ClipButton } from './clip';
import { ask } from './confirm';
import { ReactionPicker, reactionName, ReactionSign } from './emoji';
import { AttachButton, DropArea, Files, useUploads } from './files';
import { copyLink, forward, ForwardedMessage } from './forward';
import { FormatBar, Formatted, formatKey } from './format';
import { Icon } from './icons';
import { askTime, remind, when } from './later';
import { useSuggestions } from './mention';
import { Menu, Popup, Sheet } from './menu';
import { SlowMode, whyNot } from './moderation';
import { PollButton, PollView } from './poll';
import { Previews } from './previews';
import { showPerson } from './person';
import { Avatar, Typing } from './profile';
import { StatusSigns } from './status';
import { PictureMessage, StickerButton } from './stickers';
import * as store from './store';

/** Deeper replies stay at this indentation, so they remain readable on phones. */
const MAX_INDENT = 5;

export function TextChannel({ channel }: { channel: Channel }) {
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const heightBefore = useRef<number | null>(null);
  /** Newer messages are being added below old ones, which stay in place. */
  const readingOn = useRef(false);
  const title = `${channel.kind === 'text' ? '#' : ''}${store.titleOf(channel)}`;
  const canWrite = store.may(channel, 'write');
  // A deleted message stays only while there are replies to hold together.
  const messages = store.messages.value.filter((m) => !m.deleted || m.reply_count > 0);
  const readUntil = store.readUntil.value;
  const firstNew =
    readUntil && messages.find((m) => m.id > readUntil && m.author_id !== store.me.value?.id);

  useLayoutEffect(() => {
    const el = list.current!;
    if (heightBefore.current !== null) {
      // Older messages were added above; keep the ones being read in place.
      el.scrollTop += el.scrollHeight - heightBefore.current;
      heightBefore.current = null;
    } else if (readingOn.current || store.target.value) {
      readingOn.current = false;
      atBottom.current = false;
    } else if (atBottom.current || messages.at(-1)?.author_id === store.me.value?.id) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.at(-1)?.id, messages[0]?.id]);

  // Stay at the newest message when something is added to it, such as a preview.
  useLayoutEffect(() => {
    const el = list.current!;
    if (atBottom.current && !store.target.value) el.scrollTop = el.scrollHeight;
  }, [store.messages.value]);

  // The same when the on-screen keyboard shrinks the list.
  useEffect(() => {
    const el = list.current!;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  async function older() {
    heightBefore.current = list.current!.scrollHeight;
    const first = store.messages.value[0]?.id;
    await store.loadOlder();
    if (store.messages.value[0]?.id === first) heightBefore.current = null;
  }

  async function newer() {
    readingOn.current = true;
    await store.loadNewer();
  }

  function newest() {
    atBottom.current = true;
    void store.showNewest();
  }

  return (
    <>
      <div
        class="messages"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {store.hasMore.value && (
          <button class="link older" disabled={store.loading.value} onClick={older}>
            Load older messages
          </button>
        )}
        {!messages.length && !store.loading.value && (
          <p class="empty">
            Nothing here yet.
            {canWrite && ` Write the first message ${channel.kind === 'text' ? 'in' : 'to'} ${title}.`}
          </p>
        )}
        {messages.map((m, i) => {
          const day = dayOf(m);
          const previous = messages[i - 1];
          return (
            <div key={m.id}>
              {(!previous || dayOf(previous) !== day) && <h2 class="day">{day}</h2>}
              {m === firstNew && <h2 class="day new">New</h2>}
              <Root message={m} />
            </div>
          );
        })}
        {store.hasNewer.value && (
          <button class="link older" disabled={store.loading.value} onClick={newer}>
            Load newer messages
          </button>
        )}
      </div>
      {store.hasNewer.value && (
        <button class="primary newest" onClick={newest}>
          Jump to the newest messages
        </button>
      )}
      {canWrite ? (
        <Composer
          channel={channel}
          main
          label={`Message ${title}`}
          onSend={(body, files) => store.post(channel.id, body, files)}
          onPost={(input) => store.postMessage(channel.id, input)}
        />
      ) : (
        <ReadOnly channel={channel} />
      )}
      <SlowMode channel={channel} />
      <Typing channel={channel.id} />
    </>
  );
}

export const ReadOnly = ({ channel }: { channel: Channel }) => (
  <p class="read-only">{whyNot(channel, 'You can read here, but not write.')}</p>
);

/** The replies below a message by what they answer. */
export function useReplyTree(replies: Message[] | undefined): Map<string, Message[]> {
  return useMemo(() => {
    const byParent = new Map<string, Message[]>();
    for (const reply of replies ?? []) {
      const siblings = byParent.get(reply.parent_id!);
      if (siblings) siblings.push(reply);
      else byParent.set(reply.parent_id!, [reply]);
    }
    // Drop deleted replies with nothing below them. Replies are newer than what they
    // answer, so going from the newest back removes whole deleted branches.
    for (const reply of (replies ?? []).toReversed()) {
      if (!reply.deleted || byParent.get(reply.id)?.length) continue;
      const siblings = byParent.get(reply.parent_id!)!;
      siblings.splice(siblings.indexOf(reply), 1);
    }
    return byParent;
  }, [replies]);
}

/** A top-level message, with its replies folded away inside. */
function Root({ message }: { message: Message }) {
  const replies = store.threads.value.get(message.id);
  const count = message.reply_count;
  const children = useReplyTree(replies);
  return (
    <MessageRow message={message}>
      {count > 0 && (
        <button
          class="link replies-toggle"
          aria-expanded={!!replies}
          onClick={() => (replies ? store.closeThread(message.id) : store.openThread(message.id))}
        >
          <Icon name="chevron" />
          {count} {count === 1 ? 'reply' : 'replies'}
        </button>
      )}
      {replies && <Replies parent={message.id} tree={children} depth={1} />}
    </MessageRow>
  );
}

export function Replies(props: { parent: string; tree: Map<string, Message[]>; depth: number }) {
  const replies = props.tree.get(props.parent);
  if (!replies?.length) return null;
  return (
    <div class={`replies ${props.depth > MAX_INDENT ? 'flat' : ''}`}>
      {replies.map((reply) => (
        <MessageRow key={reply.id} message={reply}>
          <Replies parent={reply.id} tree={props.tree} depth={props.depth + 1} />
        </MessageRow>
      ))}
    </div>
  );
}

export function MessageRow({ message, children }: { message: Message; children?: ComponentChildren }) {
  const replying = useSignal(false);
  const picking = useSignal(false);
  const editing = useSignal(false);
  const mine = store.me.value?.id ?? '';
  const sent = new Date(message.created_at);
  const row = useRef<HTMLElement>(null);
  const title = useRef<HTMLInputElement>(null);
  const isTarget = store.target.value === message.id;
  // Messages are only shown inside their channel.
  const channel = store.selected.value!;
  const canWrite = store.may(channel, 'write');
  const canReact = store.mayReact(channel);
  const author = store.authorOf(message);
  const isBlocked = store.blocked.value.has(message.author_id);
  /** Whether to show it although we have blocked the author. */
  const shown = useSignal(false);
  const deleteQuestion =
    message.author_id === mine
      ? 'Delete this message?'
      : `Delete this message by ${author} for everyone?`;

  useEffect(() => {
    if (!isTarget) return;
    row.current?.scrollIntoView({ block: 'center' });
    const timer = setTimeout(() => (store.target.value = null), 2500);
    return () => clearTimeout(timer);
  }, [isTarget]);

  function react(emoji: string) {
    picking.value = false;
    void store.toggleReaction(message, emoji);
  }

  const saved = store.later.value.saved.some((s) => s.message.id === message.id);

  if (message.deleted) {
    return (
      <article class="message" ref={row}>
        <span class="avatar gone" aria-hidden="true" />
        <div class="message-main">
          <p class="gone">Message deleted</p>
          {children}
        </div>
      </article>
    );
  }

  if (isBlocked && !shown.value) {
    return (
      <BlockedRow row={row} onShow={() => (shown.value = true)}>
        {children}
      </BlockedRow>
    );
  }

  return (
    <article
      class={`message ${isTarget ? 'target' : ''} ${store.isForUs(message) ? 'for-us' : ''}`}
      ref={row}
    >
      <Avatar name={message.author_name} />
      <div class="message-main">
        <div class="message-own">
          <div class="meta">
            <strong title={message.author_name}>
              <button
                class={`person-name ${store.tintOf(message)}`}
                onClick={() =>
                  showPerson({ id: message.author_id, name: message.author_name }, store.guildOf(channel))
                }
              >
                {author}
              </button>
            </strong>
            <StatusSigns name={message.author_name} />
            <time dateTime={sent.toISOString()} title={sent.toLocaleString()}>
              {sent.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </time>
            {message.edited && <small>edited</small>}
            {message.pinned && (
              <small class="pinned">
                <Icon name="pin" />
                pinned
              </small>
            )}
          </div>
          {editing.value && canWrite && message.title !== null && (
            <input
              class="edit-title"
              ref={title}
              aria-label="Title"
              autocomplete="off"
              maxLength={100}
              defaultValue={message.title}
            />
          )}
          {editing.value && canWrite ? (
            <Composer
              focus
              channel={channel}
              label="Edit message"
              editing={message}
              onCancel={() => (editing.value = false)}
              onSend={async (body) => {
                const name = title.current?.value.trim();
                const same = body.trim() === message.body && (name ?? null) === message.title;
                const saved = same || (await store.edit(message, body, name));
                if (saved) editing.value = false;
                return saved;
              }}
            />
          ) : (
            <Formatted message={message} />
          )}
          {message.forwarded ? (
            <ForwardedMessage message={message} />
          ) : (
            message.files.length > 0 && <Files files={message.files} />
          )}
          {!message.forwarded && <PictureMessage message={message} />}
          {message.poll && <PollView message={message} poll={message.poll} canVote={canReact} />}
          {message.previews.length > 0 && <Previews message={message} />}
          <div class="message-actions">
            {canWrite && (
              <button
                class="icon-button"
                aria-label="Reply"
                title="Reply"
                onClick={() => (replying.value = !replying.value)}
              >
                <Icon name="reply" />
              </button>
            )}
            {canReact && (
              <Popup
                open={picking.value && !store.phone.value}
                onClose={() => (picking.value = false)}
                button={
                  <button
                    class="icon-button"
                    aria-label="Add reaction"
                    title="Add reaction"
                    aria-expanded={picking.value}
                    onClick={() => (picking.value = !picking.value)}
                  >
                    <Icon name="smile" />
                  </button>
                }
              >
                <ReactionPicker channel={channel} onPick={react} />
              </Popup>
            )}
            <Menu label="More" icon="more">
              {message.author_id === mine && canWrite && (!message.poll || message.title !== null) && (
                <button onClick={() => (editing.value = !editing.value)}>
                  <Icon name="edit" />
                  Edit
                </button>
              )}
              {store.may(channel, 'pin') && (
                <button onClick={() => store.togglePin(message)}>
                  <Icon name="pin" />
                  {message.pinned ? 'Unpin' : 'Pin'}
                </button>
              )}
              <button
                onClick={() => (saved ? store.unsave(message.id) : store.saveForLater(message.id, null))}
              >
                <Icon name="bookmark" />
                {saved ? 'Remove from later' : 'Save for later'}
              </button>
              <button onClick={() => remind(message.id)}>
                <Icon name="clock" />
                Remind me
              </button>
              {store.levelOf(channel.id) !== 'none' && (
                <button onClick={() => store.markUnread(message)}>
                  <Icon name="unread" />
                  Mark as unread
                </button>
              )}
              <button onClick={() => forward(message)}>
                <Icon name="forward" />
                Forward
              </button>
              <button onClick={() => copyLink(message)}>
                <Icon name="link" />
                Copy link
              </button>
              {message.author_id !== mine && (
                <button
                  onClick={() =>
                    store.setBlocked({ id: message.author_id, name: author }, !isBlocked)
                  }
                >
                  <Icon name="ban" />
                  {isBlocked ? 'Unblock' : 'Block'} {author}
                </button>
              )}
              {(message.author_id === mine || store.may(channel, 'delete_messages')) && (
                <button
                  class="error"
                  onClick={async () => (await ask(deleteQuestion, 'Delete')) && store.remove(message)}
                >
                  <Icon name="trash" />
                  Delete
                </button>
              )}
            </Menu>
          </div>
        </div>
        {picking.value && canReact && store.phone.value && (
          <Sheet label="Add reaction" onClose={() => (picking.value = false)}>
            <ReactionPicker channel={channel} onPick={react} />
          </Sheet>
        )}
        {message.reactions.length > 0 && (
          <div class="reactions">
            {message.reactions.map((r) => (
              <button
                key={r.emoji}
                aria-label={`${reactionName(r.emoji)} ${r.user_ids.length}`}
                aria-pressed={r.user_ids.includes(mine)}
                disabled={!canReact}
                onClick={() => react(r.emoji)}
              >
                <ReactionSign reaction={r.emoji} /> <span>{r.user_ids.length}</span>
              </button>
            ))}
          </div>
        )}
        {replying.value && canWrite && (
          <Composer
            focus
            channel={channel}
            label={`Reply to ${author}`}
            onCancel={() => (replying.value = false)}
            onSend={async (body, files) => {
              const sent = await store.post(message.channel_id, body, files, message);
              if (sent) replying.value = false;
              return sent;
            }}
            onPost={async (input) => {
              const sent = await store.postMessage(message.channel_id, { ...input, parent_id: message.id });
              if (sent) replying.value = false;
              return sent;
            }}
          />
        )}
        {children}
      </div>
    </article>
  );
}

interface ComposerProps {
  channel: Channel;
  label: string;
  focus?: boolean;
  /** Whether this is where files go that are dropped on the page. */
  main?: boolean;
  /** Whether it can be sent without text and files, because there is something else to it. */
  allowEmpty?: boolean;
  /** The message that is being changed. */
  editing?: Message;
  onSend: (body: string, files: SentFile[]) => Promise<boolean>;
  /** Sends a message that is something else than what is written here, such as a poll. */
  onPost?: (input: NewMessage) => Promise<boolean>;
  onCancel?: () => void;
}

export function Composer({ channel, label, focus, main, allowEmpty, editing, onSend, onPost, onCancel }: ComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const suggestions = useSuggestions(input, channel);
  const uploads = useUploads(channel.id);
  const busy = useSignal(false);
  const formatting = useSignal(false);

  // Before painting, so the input never shows up empty or half outside the list.
  useLayoutEffect(() => {
    const el = input.current!;
    if (editing) {
      el.value = editing.body;
      fit();
    }
    if (focus) {
      el.focus();
      el.form!.scrollIntoView({ block: 'nearest' });
    }
  }, []);

  function fit() {
    const el = input.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }

  /** Whether the files got there, also when the message then could not be sent. */
  async function submit(): Promise<boolean> {
    const el = input.current!;
    const something = () =>
      el.value.trim() ||
      uploads.list.value.length ||
      editing?.files.length ||
      editing?.forwarded ||
      editing?.sticker ||
      editing?.gif ||
      editing?.title ||
      allowEmpty;
    if (!something() || busy.value) return false;
    busy.value = true;
    suggestions.close();
    const files = await uploads.finish();
    if (files && something()) {
      const body = el.value;
      el.value = '';
      fit();
      if (await onSend(body, files)) uploads.clear();
      else if (!el.value) {
        el.value = body; // Give the text back when sending failed.
        fit();
      }
    }
    busy.value = false;
    return files !== null;
  }

  async function addClip(file: File, send: boolean): Promise<boolean> {
    const before = uploads.list.value.length;
    uploads.add([file]);
    if (uploads.list.value.length === before) return false;
    return send ? submit() : (await uploads.finish()) !== null;
  }

  async function schedule() {
    const el = input.current!;
    if (uploads.list.value.length) return store.notify('Files can only be sent right away');
    const body = el.value;
    if (!body.trim()) return store.notify('Write the message first, then choose when to send it');
    const at = await askTime('Send later');
    if (!at || !(await store.schedule(channel.id, body, at))) return;
    store.notify(`Your message will be sent ${when(at)}`);
    if (el.value === body) el.value = '';
    fit();
  }

  return (
    <form
      class="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {suggestions.list}
      {uploads.view}
      {main && <DropArea onAdd={uploads.add} />}
      {formatting.value && <FormatBar input={input} />}
      {!editing && <AttachButton onAdd={uploads.add} />}
      <button
        type="button"
        class="icon-button"
        aria-label="Formatting"
        title="Formatting"
        aria-expanded={formatting.value}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => (formatting.value = !formatting.value)}
      >
        <Icon name="format" />
      </button>
      <textarea
        ref={input}
        rows={1}
        maxLength={4000}
        aria-label={label}
        placeholder={label}
        onInput={() => {
          fit();
          suggestions.update();
          if (!editing && input.current!.value.trim()) store.tellTyping(channel.id);
        }}
        onPaste={(e) => {
          const files = [...(e.clipboardData?.files ?? [])];
          if (!files.length || editing) return;
          // Text that is copied from office programs comes with a picture of it.
          if (e.clipboardData!.types.includes('text/plain')) return;
          e.preventDefault();
          uploads.add(files);
        }}
        onClick={suggestions.update}
        onKeyUp={(e) => /^(Arrow(Left|Right)|Home|End)$/.test(e.key) && suggestions.update()}
        onBlur={suggestions.close}
        onKeyDown={(e) => {
          if (suggestions.onKeyDown(e)) return e.preventDefault();
          if (e.key === 'Escape') onCancel?.();
          if (formatKey(e)) return e.preventDefault();
          // On-screen keyboards have no Shift+Enter, so there Enter makes a new line.
          const touch = matchMedia('(pointer: coarse)').matches;
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touch) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {!editing && (
        <ClipButton
          sends={() => !input.current!.value.trim() && !uploads.list.value.length}
          onDone={addClip}
        />
      )}
      {onPost && <StickerButton channel={channel} onPost={onPost} />}
      {main && onPost && <PollButton onPost={onPost} />}
      {main && channel.kind !== 'forum' && (
        <button type="button" class="icon-button" aria-label="Schedule" title="Send later" onClick={schedule}>
          <Icon name="clock" />
        </button>
      )}
      <button class="icon-button send" aria-label={editing ? 'Save' : 'Send'} disabled={busy.value}>
        <Icon name="send" />
      </button>
    </form>
  );
}

function dayOf(message: Message): string {
  return new Date(message.created_at).toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
}
