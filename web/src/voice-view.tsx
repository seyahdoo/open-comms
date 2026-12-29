import { useEffect, useRef } from 'preact/hooks';
import type { Channel } from './api';
import { VoiceButtons } from './app';
import { Icon } from './icons';
import { Avatar } from './profile';
import * as sound from './sound';
import * as store from './store';
import * as voice from './voice';

export function VoiceChannel({ channel }: { channel: Channel }) {
  const people = store.rooms.value.get(channel.id) ?? [];
  const joined = voice.channelId.value === channel.id;
  const screens = joined
    ? people.flatMap((p) => {
        const own = p.session === voice.session.value;
        const track = own ? voice.ownScreen.value : voice.screens.value.get(p.session);
        return p.sharing && track ? [{ ...p, own, track }] : [];
      })
    : [];

  return (
    <div class="voice">
      {sound.soundBlocked.value && (
        <button class="primary" onClick={sound.enableSound}>
          Turn on sound
        </button>
      )}
      {screens.length > 0 && (
        <div class="screens">
          {screens.map((s) => (
            <Screen
              key={s.session}
              track={s.track}
              label={s.own ? 'Your screen' : `${s.name}'s screen`}
            />
          ))}
        </div>
      )}
      {people.length > 0 ? (
        <ul class="people">
          {people.map((p) => (
            <li key={p.session}>
              <Avatar name={p.name} speaking={store.speaking.value.has(p.session)} />
              <span class="name">{p.name}</span>
              <span class="flags">
                {p.muted && <Icon name="micOff" />}
                {p.sharing && <Icon name="screen" />}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p class="empty">Nobody is in {channel.name} right now.</p>
      )}
      {joined ? (
        <VoiceButtons />
      ) : (
        <button class="primary join" onClick={() => voice.join(channel.id)}>
          Join voice
        </button>
      )}
    </div>
  );
}

function Screen({ track, label }: { track: MediaStreamTrack; label: string }) {
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = video.current!;
    el.srcObject = new MediaStream([track]);
    el.play().catch(() => {}); // Removed again before it started.
    return () => {
      el.srcObject = null;
    };
  }, [track]);

  function fullscreen() {
    const el = video.current! as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    // iPhones only offer full screen on the video itself, under an older name.
    if (el.requestFullscreen) void el.requestFullscreen();
    else el.webkitEnterFullscreen?.();
  }

  return (
    <figure>
      <div class="picture">
        <video ref={video} muted playsInline aria-label={label} />
      </div>
      <figcaption>
        {label}
        <button class="icon-button" aria-label="Full screen" title="Full screen" onClick={fullscreen}>
          <Icon name="expand" />
        </button>
      </figcaption>
    </figure>
  );
}
