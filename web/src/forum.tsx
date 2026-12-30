// Channels whose messages are posts with a title. People talk below each post.

import { useSignal } from '@preact/signals';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { Channel, Message, NewMessage } from './api';
import { plain } from './format';
import { Icon } from './icons';
import { SlowMode } from './moderation';
import { Avatar, Typing } from './profile';
import * as store from './store';
import { Composer, MessageRow, ReadOnly, Replies, useReplyTree } from './text';

export function ForumChannel({ channel }: { channel: Channel }) {
  const post = store.messages.value.find((m) => m.id === store.openPostId.value);
  return (
    <>
      {post ? <Post key={post.id} channel={channel} post={post} /> : <Posts channel={channel} />}
      <SlowMode channel={channel} />
      <Typing channel={channel.id} />
    </>
  );
}

function Posts({ channel }: { channel: Channel }) {
  const writing = useSignal(false);
  const title = useSignal('');
  const canWrite = store.may(channel, 'write');
  const posts = store.messages.value
    .filter((m) => !m.deleted || m.reply_count > 0)
    .sort((a, b) => ((a.active ?? a.id) < (b.active ?? b.id) ? 1 : -1));
  const readUntil = store.readUntil.value;

  const send = (input: NewMessage) => store.postMessage(channel.id, { ...input, title: title.value });

  return (
    <>
      <div class="posts">
        {canWrite && !writing.value && (
          <button class="primary" onClick={() => (writing.value = true)}>
            New post
          </button>
        )}
        {!posts.length && !store.loading.value && <p class="empty">Nothing here yet.</p>}
        <ul aria-label="Posts">
          {posts.map((post) => (
            <li key={post.id}>
              <PostButton post={post} isNew={!!readUntil && (post.active ?? post.id) > readUntil} />
            </li>
          ))}
        </ul>
        {store.hasMore.value && (
          <button class="link older" disabled={store.loading.value} onClick={store.loadOlder}>
            Load older posts
          </button>
        )}
      </div>
      {canWrite ? (
        writing.value && (
          <div class="new-post" role="group" aria-label="New post">
            <div class="row">
              <input
                aria-label="Title"
                placeholder="Title"
                autocomplete="off"
                maxLength={100}
                value={title.value}
                onInput={(e) => (title.value = e.currentTarget.value)}
                ref={(el) => void (el && !title.value && el.focus())}
              />
              <button class="link" onClick={() => (writing.value = false)}>
                Cancel
              </button>
            </div>
            <Composer
              main
              channel={channel}
              label="What is it about?"
              allowEmpty
              onSend={(body, files) =>
                send({
                  body,
                  files: files.map((f) => f.id),
                  spoilers: files.filter((f) => f.spoiler).map((f) => f.id),
                })
              }
              onPost={send}
            />
          </div>
        )
      ) : (
        <ReadOnly channel={channel} />
      )}
    </>
  );
}

function PostButton({ post, isNew }: { post: Message; isNew: boolean }) {
  const active = store.timeOf(post.active ?? post.id);
  const blocked = store.blocked.value.has(post.author_id);
  const about = blocked ? '' : plain(post.body);
  const title = blocked ? 'Post by someone you blocked' : post.title;
  return (
    <button class={`post ${isNew ? 'new' : ''}`} onClick={() => store.openPost(post.id)}>
      {blocked ? <span class="avatar gone" aria-hidden="true" /> : <Avatar name={post.author_name} />}
      <span class="message-main">
        <strong class="name">{title ?? 'Deleted post'}</strong>
        {about && <span class="about">{about}</span>}
        <small>
          {post.pinned && <Icon name="pin" />}
          {!post.deleted && !blocked && `${store.authorOf(post)} · `}
          {post.reply_count} {post.reply_count === 1 ? 'reply' : 'replies'} ·{' '}
          {active.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
          {isNew && <b> · New</b>}
        </small>
      </span>
    </button>
  );
}

function Post({ channel, post }: { channel: Channel; post: Message }) {
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(false);
  const replies = store.threads.value.get(post.id);
  const tree = useReplyTree(replies);
  const last = replies?.at(-1);
  const seen = useRef<string | undefined>(undefined);

  // Starts at the post, and then follows the newest replies for whoever is reading those.
  useLayoutEffect(() => {
    const own = seen.current !== undefined && last?.author_id === store.me.value?.id;
    if (replies) seen.current = last?.id ?? '';
    if (store.target.value || !(atBottom.current || own)) return;
    list.current!.scrollTop = list.current!.scrollHeight;
  }, [last?.id, !!replies]);

  return (
    <>
      <div class="post-head">
        <button class="icon-button back" aria-label="All posts" title="All posts" onClick={store.closePost}>
          <Icon name="chevron" />
        </button>
        <h2>{post.title ?? 'Deleted post'}</h2>
      </div>
      <div
        class="messages post-messages"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight > el.clientHeight && el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        <MessageRow message={post} />
        <div class="post-replies">
          <Replies parent={post.id} tree={tree} depth={1} />
        </div>
      </div>
      {!store.may(channel, 'write') ? (
        <ReadOnly channel={channel} />
      ) : (
        !post.deleted && (
          <Composer
            main
            channel={channel}
            label={`Reply to ${post.title}`}
            onSend={(body, files) => store.post(channel.id, body, files, post)}
            onPost={(input) => store.postMessage(channel.id, { ...input, parent_id: post.id })}
          />
        )
      )}
    </>
  );
}
