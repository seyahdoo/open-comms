import { useEffect, useRef } from 'preact/hooks';
import type { Channel, Participant } from './api';
import { VoiceButtons } from './app';
import { Icon } from './icons';
import { whyNot } from './moderation';
import { Avatar } from './profile';
import * as sound from './sound';
import * as store from './store';
import * as voice from './voice';

export function VoiceChannel({ channel }: { channel: Channel }) {
  const people = store.rooms.value.get(channel.id) ?? [];
  const called = (p: Participant) => store.calledAt(channel.id, p.user_id, p.name);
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
              label={s.own ? 'Your screen' : `${called(s)}'s screen`}
            />
          ))}
        </div>
      )}
      {people.length > 0 ? (
        <ul class="people">
          {people.map((p) => {
            const own = joined && p.session === voice.session.value;
            const camera = own ? voice.ownCamera.value : voice.cameras.value.get(p.session);
            const speaking = store.speaking.value.has(p.session);
            return (
              <li key={p.session} class={joined && p.camera && camera ? 'on-camera' : ''}>
                {joined && p.camera && camera ? (
                  <Camera track={camera} name={called(p)} own={own} speaking={speaking} />
                ) : (
                  <Avatar name={p.name} speaking={speaking} />
                )}
                <span class="name" title={p.name}>
                  {called(p)}
                </span>
                <span class="flags">
                  {p.muted && <Icon name="micOff" />}
                  {p.camera && <Icon name="camera" />}
                  {p.sharing && <Icon name="screen" />}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="empty">Nobody is in {channel.name} right now.</p>
      )}
      {joined ? (
        <VoiceButtons />
      ) : !store.may(channel, 'voice') ? (
        <p class="empty">{whyNot(channel, 'You are not allowed to join calls here.')}</p>
      ) : (
        <button class="primary join" onClick={() => voice.join(channel.id)}>
          Join voice
        </button>
      )}
    </div>
  );
}

interface CameraProps {
  track: MediaStreamTrack;
  name: string;
  own: boolean;
  speaking: boolean;
}

function Camera({ track, name, own, speaking }: CameraProps) {
  const video = useVideo(track);
  const mirror = own && voice.mirrored.value;
  return (
    <div class={`camera ${speaking ? 'speaking' : ''}`}>
      <video
        ref={video}
        class={mirror ? 'mirror' : ''}
        muted
        playsInline
        aria-label={own ? 'Your camera' : `${name}'s camera`}
      />
      {own && voice.canTurnCamera.value ? (
        <button
          class="icon-button"
          aria-label="Use the other camera"
          title="Use the other camera"
          onClick={voice.turnCamera}
        >
          <Icon name="turn" />
        </button>
      ) : (
        !own && (
          <button
            class="icon-button"
            aria-label="Full screen"
            title="Full screen"
            onClick={() => fullscreen(video.current!)}
          >
            <Icon name="expand" />
          </button>
        )
      )}
    </div>
  );
}

/** Shows a track in a video element. */
function useVideo(track: MediaStreamTrack) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = video.current!;
    el.srcObject = new MediaStream([track]);
    el.play().catch(() => {}); // Removed again before it started.
    return () => {
      el.srcObject = null;
    };
  }, [track]);
  return video;
}

function fullscreen(el: HTMLVideoElement & { webkitEnterFullscreen?: () => void }) {
  // iPhones only offer full screen on the video itself, under an older name.
  if (el.requestFullscreen) void el.requestFullscreen();
  else el.webkitEnterFullscreen?.();
}

function Screen({ track, label }: { track: MediaStreamTrack; label: string }) {
  const video = useVideo(track);
  return (
    <figure>
      <div class="picture">
        <video ref={video} muted playsInline aria-label={label} />
      </div>
      <figcaption>
        {label}
        <button
          class="icon-button"
          aria-label="Full screen"
          title="Full screen"
          onClick={() => fullscreen(video.current!)}
        >
          <Icon name="expand" />
        </button>
      </figcaption>
    </figure>
  );
}
