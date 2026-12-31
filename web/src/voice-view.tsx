import { useEffect, useRef } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import type { Channel, Participant } from './api';
import { HoldButton } from './hold';
import { Icon } from './icons';
import { whyNot } from './moderation';
import { Avatar } from './profile';
import * as sound from './sound';
import * as store from './store';
import * as voice from './voice';
import { VoiceButtons } from './voice-buttons';
import { PersonOptions, usesOptions } from './voice-person';

/** A voice channel, or with `inside` the call of a conversation, which is above the messages. */
export function VoiceChannel({ channel, inside }: { channel: Channel; inside?: boolean }) {
  /** The session of the person whose options are open. */
  const chosen = useSignal<number | null>(null);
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
    <div class={`voice ${inside ? 'inside' : ''}`}>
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
      {joined && !inside && !screens.length && <CallTime />}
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
                {!own && usesOptions(channel, p, joined) ? (
                  <button
                    class="person-options"
                    aria-label={`Options for ${p.name}`}
                    title="Volume and more"
                    onClick={() => (chosen.value = p.session)}
                  >
                    <span class={`name ${store.tint(store.colorAt(channel.id, p.user_id))}`} title={p.name}>
                      {called(p)}
                    </span>
                    <Icon name="more" />
                  </button>
                ) : (
                  <span class={`name ${store.tint(store.colorAt(channel.id, p.user_id))}`} title={p.name}>
                      {called(p)}
                    </span>
                )}
                <span class="flags">
                  {(p.muted || p.silenced) && <Icon name="micOff" />}
                  {p.deafened && <Icon name="headphonesOff" />}
                  {p.camera && <Icon name="camera" />}
                  {p.sharing && <Icon name="screen" />}
                </span>
                {store.played.value.has(p.session) && <span class="played">🔊 {store.played.value.get(p.session)}</span>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="empty">Nobody is in {store.titleOf(channel)} right now.</p>
      )}
      {people.some((p) => p.session === chosen.value) && (
        <PersonOptions
          channel={channel}
          person={people.find((p) => p.session === chosen.value)!}
          joined={joined}
          onClose={() => (chosen.value = null)}
        />
      )}
      {joined ? (
        <VoiceButtons all />
      ) : !store.may(channel, 'voice') ? (
        <p class="empty">{whyNot(channel, 'You are not allowed to join calls here.')}</p>
      ) : (
        <HoldButton
          label={inside ? 'Join call' : 'Join voice'}
          onDone={() => void (inside ? store.call(channel) : voice.join(channel.id))}
        />
      )}
    </div>
  );
}

/** How long we have been in the call. */
function CallTime() {
  const now = useSignal(Date.now());
  useEffect(() => {
    const timer = setInterval(() => (now.value = Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const since = voice.joinedAt.value;
  if (since === null) return null;
  const seconds = Math.max(0, Math.floor((now.value - since) / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const text = `${hours ? `${hours}:${two(minutes)}` : minutes}:${two(seconds % 60)}`;
  return (
    <div class="giant" role="timer" aria-label="Time in the call" style={{ '--length': text.length }}>
      {text}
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
