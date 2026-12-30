// The window for our own account.

import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { encode } from 'uqr';
import { api, type Confirmation, type Device, type Security } from './api';
import { Icon } from './icons';
import { Avatar, PictureChoice } from './profile';
import { CodeInput, RESET } from './sign-in';
import { QuietChoice, StatusChoice, StatusSigns } from './status';
import * as store from './store';

export function Account() {
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = useSignal(false);
  /** The title of the section that is open. */
  const open = useSignal<string | null>(null);
  const { name, runs_server: runsServer } = store.me.value!;
  const close = () => dialog.current?.close();
  const closed = () => {
    visible.value = false;
    open.value = null;
  };
  const section = (title: string, content: () => ComponentChildren) => (
    <Section title={title} open={open.value === title} onToggle={(on) => (open.value = on ? title : null)}>
      {content}
    </Section>
  );

  return (
    <>
      <button
        class="account-button"
        aria-label={`Account: ${name}`}
        title="Your account"
        onClick={() => {
          visible.value = true;
          dialog.current?.showModal();
        }}
      >
        <Avatar name={name} />
        <span class="account-name">
          <span class="name">{name}</span>
          <StatusSigns name={name} />
        </span>
      </button>
      <dialog ref={dialog} aria-label="Account" onClose={closed}>
        <div class="forms">
          <PictureChoice />
          <StatusChoice />
          {visible.value && <QuietChoice />}
          <div class="account-settings">
            {section('Password', () => (
              <PasswordForm onDone={close} />
            ))}
            {section('Devices', () => (
              <Devices />
            ))}
            {section('Two-factor sign-in', () => (
              <SecondFactor />
            ))}
            {section('Recovery codes', () => (
              <RecoveryCodes />
            ))}
            {runsServer &&
              section('Reset someone’s password', () => (
                <ResetLink />
              ))}
          </div>
          <button class="link" onClick={close}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}

interface SectionProps {
  title: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: () => ComponentChildren;
}

function Section({ title, open, onToggle, children }: SectionProps) {
  const root = useRef<HTMLElement>(null);
  // They are at the end of a long window, where the content would be out of sight.
  useEffect(() => {
    if (open) root.current?.scrollIntoView({ block: 'start' });
  }, [open]);
  return (
    <section class="account-section" ref={root}>
      <button aria-expanded={open} onClick={() => onToggle(!open)}>
        {title}
        <Icon name="chevron" />
      </button>
      {open && <div>{children()}</div>}
    </section>
  );
}

/** Runs actions one at a time, and keeps the error of the last one. */
function useAction() {
  const error = useSignal('');
  const busy = useSignal(false);
  async function run(action: () => Promise<void>) {
    error.value = '';
    busy.value = true;
    try {
      await action();
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  return { error, busy, run };
}

function Problem({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p class="error" role="alert">
      {text}
    </p>
  );
}

function PasswordForm({ onDone }: { onDone: () => void }) {
  const { error, busy, run } = useAction();

  function submit(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    void run(async () => {
      await api.changePassword(String(data.get('current')), String(data.get('new')));
      onDone();
      store.notify('Password changed. Your other devices are signed out.');
    });
  }

  return (
    <form onSubmit={submit}>
      <label>
        Current password
        <input name="current" type="password" autocomplete="current-password" required />
      </label>
      <label>
        New password
        <input name="new" type="password" autocomplete="new-password" minLength={8} required />
        <small>At least 8 characters</small>
      </label>
      <Problem text={error.value} />
      <button class="primary" disabled={busy.value}>
        Change password
      </button>
    </form>
  );
}

/** Where we are signed in. */
function Devices() {
  const devices = useSignal<Device[] | null>(null);
  const { error, busy, run } = useAction();
  const load = async () => void (devices.value = await api.devices());

  useEffect(() => void run(load), []);

  const signOut = (action: () => Promise<void>) =>
    run(async () => {
      try {
        await action();
      } finally {
        await load();
      }
    });

  return (
    <>
      <ul class="devices">
        {devices.value?.map((d) => (
          <li key={d.id}>
            <div>
              <span>{describe(d.browser)}</span>
              <small>{d.current ? 'This device' : `Last used ${ago(d.seen_at)}`}</small>
              {d.signed_in_at && <small>Signed in {date(d.signed_in_at)}</small>}
            </div>
            {!d.current && (
              <button
                class="link"
                aria-label={`Sign out ${describe(d.browser)}`}
                disabled={busy.value}
                onClick={() => signOut(() => api.signOutDevice(d.id))}
              >
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
      {devices.value?.some((d) => !d.current) && (
        <>
          <button class="link error" disabled={busy.value} onClick={() => signOut(api.signOutOthers)}>
            Sign out all others
          </button>
          <small>If you do not know one of them, sign it out and change your password.</small>
        </>
      )}
      <Problem text={error.value} />
    </>
  );
}

/** How our account is secured, once it is loaded. */
function useSecurity(run: (action: () => Promise<void>) => Promise<void>) {
  const security = useSignal<Security | null>(null);
  useEffect(() => void run(async () => void (security.value = await api.security())), []);
  return security;
}

/** Asks for what it takes to do something important. */
function ConfirmInputs({ security, label }: { security: Security; label: string }) {
  return (
    <>
      <label>
        {label}
        <input name="password" type="password" autocomplete="current-password" required />
      </label>
      {security.second_factor && (
        <label>
          Code
          <input name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck={false} required />
          <small>From your authenticator app, or a recovery code</small>
        </label>
      )}
    </>
  );
}

const confirmationIn = (data: FormData): Confirmation => ({
  password: String(data.get('password')),
  code: data.has('code') ? String(data.get('code')) : undefined,
});

/** Turning two-factor sign-in on and off. */
function SecondFactor() {
  const { error, busy, run } = useAction();
  const security = useSecurity(run);
  /** While adding it to the app. */
  const setup = useSignal<{ secret: string; uri: string } | null>(null);
  const codes = useSignal<string[]>([]);

  const submit = (action: (data: FormData) => Promise<void>) => (e: SubmitEvent) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    void run(() => action(data));
  };

  const start = submit(async (data) => {
    setup.value = await api.setUpSecondFactor(confirmationIn(data));
  });
  const turnOn = submit(async (data) => {
    codes.value = (await api.turnOnSecondFactor(String(data.get('code')))).codes;
    setup.value = null;
    security.value = await api.security();
    store.notify('Two-factor sign-in is on');
  });
  const turnOff = submit(async (data) => {
    await api.turnOffSecondFactor(confirmationIn(data));
    security.value = await api.security();
    store.notify('Two-factor sign-in is off');
  });

  if (!security.value) return <Problem text={error.value} />;
  if (codes.value.length) {
    return (
      <>
        <p>
          <strong>Two-factor sign-in is on.</strong> If you lose your phone, you need one of these recovery
          codes.
        </p>
        <NewCodes codes={codes.value} />
      </>
    );
  }
  if (setup.value) {
    return (
      <form key="on" onSubmit={turnOn}>
        <p>Scan this with an authenticator app, such as Google Authenticator, Aegis or 1Password.</p>
        <QrCode text={setup.value.uri} />
        <p>
          <a href={setup.value.uri}>Open the app on this device</a>, or type this key into it:
        </p>
        <code class="secret">{setup.value.secret.match(/.{4}/g)!.join(' ')}</code>
        <CodeInput />
        <Problem text={error.value} />
        <button class="primary" disabled={busy.value}>
          Turn on
        </button>
      </form>
    );
  }
  const on = security.value.second_factor;
  return (
    <form key={on ? 'off' : 'start'} onSubmit={on ? turnOff : start}>
      <p>
        {on
          ? 'It is on. Signing in takes a code from your authenticator app as well as your password.'
          : 'Signing in then also takes a code from an app on your phone, so that your password alone is not enough.'}
      </p>
      <ConfirmInputs security={security.value} label="Current password" />
      <Problem text={error.value} />
      <button class="primary" disabled={busy.value}>
        {on ? 'Turn off' : 'Set up'}
      </button>
    </form>
  );
}

/** Black on white in the dark theme too, because some apps cannot read it otherwise. */
function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 4 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return (
    <svg class="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code" shape-rendering="crispEdges">
      <path d={path} />
    </svg>
  );
}

/** Codes that replace a forgotten password, or the authenticator app. */
function RecoveryCodes() {
  /** Only right after they were made. */
  const codes = useSignal<string[]>([]);
  const { error, busy, run } = useAction();
  const security = useSecurity(run);

  function create(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    void run(async () => {
      codes.value = (await api.createRecoveryCodes(confirmationIn(data))).codes;
    });
  }

  if (codes.value.length) return <NewCodes codes={codes.value} />;
  if (!security.value) return <Problem text={error.value} />;
  const { recovery_codes: left, second_factor: second } = security.value;
  return (
    <form onSubmit={create}>
      <p>
        {second
          ? 'A recovery code replaces your authenticator app if you lose it, or your password if you forget it.'
          : 'With a recovery code you can choose a new password if you forget yours.'}{' '}
        Each code works once.{' '}
        {left ? `You have ${left} left. New ones replace them.` : 'You have none yet.'}
      </p>
      <ConfirmInputs security={security.value} label="Current password" />
      <Problem text={error.value} />
      <button class="primary" disabled={busy.value}>
        Create recovery codes
      </button>
    </form>
  );
}

function NewCodes({ codes }: { codes: string[] }) {
  function download() {
    const about = `Recovery codes for ${store.me.value!.name} at ${location.host}\nEach works once.\n\n`;
    const file = new Blob([about, codes.join('\n'), '\n'], { type: 'text/plain' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = 'open-comms-recovery-codes.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  }

  return (
    <>
      <p>
        Save these where you find them without this app. They will not be shown again, and earlier ones
        no longer work.
      </p>
      <ul class="codes">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div class="row">
        <button class="primary" onClick={() => copy(codes.join('\n'), 'Recovery codes copied')}>
          Copy
        </button>
        <button class="link" onClick={download}>
          Download
        </button>
      </div>
    </>
  );
}

/** For whoever runs the server. */
function ResetLink() {
  /** Whom the link is for. */
  const made = useSignal<{ name: string; link: string } | null>(null);
  const { error, busy, run } = useAction();
  const security = useSecurity(run);

  function create(e: SubmitEvent) {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const name = String(data.get('person')).trim();
    void run(async () => {
      const { code } = await api.createReset(name, data.has('lost'), confirmationIn(data));
      made.value = { name, link: `${location.origin}/${RESET}${code}` };
    });
  }

  if (made.value) {
    const { name, link } = made.value;
    return (
      <>
        <p>
          Send this to {name}, in a way that only they can read it: whoever opens it can take over the
          account. It works once, within 24 hours.
        </p>
        <label>
          Reset link
          <input value={link} readOnly onFocus={(e) => e.currentTarget.select()} />
        </label>
        <button class="primary" onClick={() => copy(link, 'Reset link copied')}>
          Copy link
        </button>
      </>
    );
  }
  if (!security.value) return <Problem text={error.value} />;
  return (
    <form onSubmit={create}>
      <p>
        You run this server, so you can make a link with which someone chooses a new password. Make sure
        that it is really them who asks.
      </p>
      <label>
        Their name
        <input name="person" autocomplete="off" autocapitalize="none" list="known-people" required />
        <datalist id="known-people">
          {[...store.people.value.keys()]
            .filter((name) => name !== store.me.value!.name)
            .map((name) => (
              <option key={name} value={name} />
            ))}
        </datalist>
      </label>
      <label class="choice">
        <input type="checkbox" name="lost" />
        They also lost their authenticator app: turn off their two-factor sign-in
      </label>
      <ConfirmInputs security={security.value} label="Your own password" />
      <Problem text={error.value} />
      <button class="primary" disabled={busy.value}>
        Create reset link
      </button>
    </form>
  );
}

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    store.notify(done);
  } catch {
    store.notify('Select and copy it yourself; the browser did not allow it');
  }
}

/** The first match counts, because most browsers also claim to be others. */
const BROWSERS: [RegExp, string][] = [
  [/Edg/, 'Edge'],
  [/OPR/, 'Opera'],
  [/SamsungBrowser/, 'Samsung Internet'],
  [/Firefox|FxiOS/, 'Firefox'],
  [/Chrome|CriOS/, 'Chrome'],
  // Web apps on the Home Screen of an iPhone leave out the name.
  [/Safari|iPhone|iPad/, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X/, 'Mac'], // Many iPads too.
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

function describe(browser: string | null): string {
  const find = (list: [RegExp, string][]) => list.find(([sign]) => sign.test(browser ?? ''))?.[1];
  const [name, system] = [find(BROWSERS), find(SYSTEMS)];
  if (name && system) return `${name} on ${system}`;
  return name ?? system ?? 'Unknown device';
}

const date = (at: number) => new Date(at).toLocaleDateString([], { dateStyle: 'medium' });

/** The server only knows it to within a few minutes. */
function ago(at: number | null): string {
  if (!at) return 'before this list existed';
  const minutes = (Date.now() - at) / 60_000;
  if (minutes < 10) return 'just now';
  if (minutes < 60) return `${Math.round(minutes)} minutes ago`;
  if (minutes < 24 * 60) {
    const hours = Math.round(minutes / 60);
    return hours === 1 ? 'an hour ago' : `${hours} hours ago`;
  }
  return `on ${date(at)}`;
}
