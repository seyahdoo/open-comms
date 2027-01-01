// What people see who are not signed in, and choosing a new password with a link.

import { signal, useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { api, type SignedIn } from './api';
import { codeIn, invitedWith } from './guilds';
import * as store from './store';

/** Links for a new password end in `#reset=CODE`, which browsers do not send, like invites. */
export const RESET = '#reset=';
const resetIn = () => (location.hash.startsWith(RESET) ? location.hash.slice(RESET.length) : '');
/** The code of the link that was opened, if any. */
export const resetCode = signal(resetIn());
addEventListener('hashchange', () => {
  if (resetIn()) resetCode.value = resetIn();
});

type Mode = 'sign-in' | 'create' | 'recover';
const TITLES: Record<Mode, string> = {
  'sign-in': 'Sign in to Open Comms',
  create: 'Create your account',
  recover: 'Forgot your password?',
};
const ACTIONS: Record<Mode, string> = {
  'sign-in': 'Sign in',
  create: 'Create account',
  recover: 'Set new password',
};

/** Goes on with a code. */
type WithCode = (code: string) => Promise<void>;

export function SignIn() {
  /** Set while asking for a code. */
  const next = useSignal<WithCode | null>(null);
  const invite = useSignal(invitedWith());
  const mode = useSignal<Mode>(invite.value ? 'create' : 'sign-in');
  const { busy, error, run } = useSubmit();

  // Opening an invite link in a tab that already shows the app does not reload it.
  useEffect(() => {
    const onHashChange = () => {
      if (!invitedWith()) return;
      invite.value = invitedWith();
      mode.value = 'create';
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const submit = (e: SubmitEvent) =>
    run(e, async (form) => {
      const name = String(form.get('name'));
      const password = String(form.get('password'));
      if (mode.value === 'create') {
        const user = await api.register(name, password, codeIn(String(form.get('invite'))));
        // With an existing account the invite stays, to join the guild after signing in.
        history.replaceState(history.state, '', location.pathname);
        store.signedIn(user);
      } else if (mode.value === 'recover') {
        const code = String(form.get('code'));
        await enter(async (second) => {
          const user = await api.recover(name, code, password, second);
          if (!('second_factor' in user)) store.notify('Password changed. That recovery code is used up.');
          return user;
        });
      } else {
        await enter((code) => api.login(name, password, code));
      }
    });

  /** Signs in, and asks for a code if that is needed. */
  async function enter(signIn: (code?: string) => Promise<SignedIn>) {
    const withCode = async (code?: string) => {
      const user = await signIn(code);
      if ('second_factor' in user) next.value = withCode;
      else store.signedIn(user);
    };
    await withCode();
  }

  function go(to: Mode) {
    mode.value = to;
    error.value = '';
  }

  if (next.value) {
    return (
      <CodeStep
        onCode={next.value}
        // To replace the password with one, it takes something else as well.
        orRecoveryCode={mode.value === 'sign-in'}
        onCancel={() => (next.value = null)}
      />
    );
  }
  const creating = mode.value === 'create';
  const recovering = mode.value === 'recover';
  return (
    <Page title={TITLES[mode.value]} onSubmit={submit}>
      {creating && (
        <label>
          Invite
          <input
            name="invite"
            autocomplete="off"
            value={invite.value}
            onInput={(e) => (invite.value = e.currentTarget.value)}
            required
          />
          <small>The link or code you were sent</small>
        </label>
      )}
      {recovering && (
        <p>
          Ask whoever runs this server for a link to choose a new one. Or use one of your recovery codes,
          if you saved some.
        </p>
      )}
      <label>
        Name
        <input name="name" autocomplete="username" autocapitalize="none" required autofocus />
      </label>
      {recovering && (
        <label>
          Recovery code
          <input name="code" autocomplete="off" autocapitalize="none" spellcheck={false} required />
        </label>
      )}
      <PasswordInput key={mode.value} isNew={mode.value !== 'sign-in'} label={recovering ? 'New password' : 'Password'} />
      <Problem text={error.value} />
      <button class="primary" disabled={busy.value}>
        {ACTIONS[mode.value]}
      </button>
      {mode.value === 'sign-in' ? (
        <>
          <button type="button" class="link" onClick={() => go('create')}>
            I have an invite
          </button>
          <button type="button" class="link" onClick={() => go('recover')}>
            Forgot password?
          </button>
        </>
      ) : (
        <button type="button" class="link" onClick={() => go('sign-in')}>
          {creating ? 'I already have an account' : 'Back'}
        </button>
      )}
    </Page>
  );
}

interface CodeStepProps {
  onCode: WithCode;
  /** Whether a recovery code does it too. */
  orRecoveryCode: boolean;
  onCancel: () => void;
}

/** The second step for people with two-factor sign-in. */
function CodeStep({ onCode, orRecoveryCode, onCancel }: CodeStepProps) {
  const recovering = useSignal(false);
  const { busy, error, run } = useSubmit();
  const submit = (e: SubmitEvent) => run(e, (form) => onCode(String(form.get('code'))));

  return (
    <Page title="Confirm that it is you" onSubmit={submit}>
      {recovering.value ? (
        <label key="recovery">
          Recovery code
          <input name="code" autocomplete="off" autocapitalize="none" spellcheck={false} required ref={focus} />
          <small>Each works once</small>
        </label>
      ) : (
        <CodeInput key="app" autofocus />
      )}
      <Problem text={error.value} />
      <button class="primary" disabled={busy.value}>
        Continue
      </button>
      {orRecoveryCode && (
        <button
          type="button"
          class="link"
          onClick={() => {
            recovering.value = !recovering.value;
            error.value = '';
          }}
        >
          {recovering.value ? 'Use the authenticator app' : 'Use a recovery code instead'}
        </button>
      )}
      <button type="button" class="link" onClick={onCancel}>
        Back
      </button>
    </Page>
  );
}

const focus = (el: HTMLInputElement | null) => el?.focus();

/** For a code from the authenticator app. */
export function CodeInput({ autofocus }: { autofocus?: boolean }) {
  return (
    <label>
      Code
      <input
        name="code"
        autocomplete="one-time-code"
        inputMode="numeric"
        pattern="[0-9 ]{6,7}"
        title="The 6 digits that the app shows"
        maxLength={7}
        required
        ref={autofocus ? focus : undefined}
      />
      <small>The 6 digits in your authenticator app</small>
    </label>
  );
}

/** For people who follow a link, whether or not someone is signed in here. */
export function ResetPassword() {
  const code = resetCode.value;
  /** Whose password it is, once we know. */
  const name = useSignal('');
  /** The new password, while a code is needed to sign in with it. */
  const changed = useSignal<string | null>(null);
  const { busy, error, run } = useSubmit();

  useEffect(() => {
    name.value = '';
    error.value = '';
    api.checkReset(code).then(
      (reset) => (name.value = reset.name),
      (e: Error) => (error.value = e.message),
    );
  }, [code]);

  function leave() {
    history.replaceState(history.state, '', location.pathname);
    // Forgets whoever was signed in here before.
    location.reload();
  }

  const submit = (e: SubmitEvent) =>
    run(e, async (form) => {
      const password = String(form.get('password'));
      if ('second_factor' in (await api.useReset(code, password))) changed.value = password;
      else leave();
    });

  if (changed.value !== null) {
    const password = changed.value;
    const signIn = async (second: string) => {
      await api.login(name.value, password, second);
      leave();
    };
    return <CodeStep onCode={signIn} orRecoveryCode onCancel={leave} />;
  }

  return (
    <Page title="Choose a new password" onSubmit={submit}>
      {name.value && (
        <>
          <p>
            For the account <strong>{name.value}</strong>. This signs out all its other devices.
          </p>
          {/* For password managers. */}
          <input name="name" autocomplete="username" value={name.value} readOnly hidden />
          <PasswordInput isNew label="New password" />
        </>
      )}
      <Problem text={error.value} />
      {name.value && (
        <button class="primary" disabled={busy.value}>
          Set new password
        </button>
      )}
      <button type="button" class="link" onClick={leave}>
        Cancel
      </button>
    </Page>
  );
}

function useSubmit() {
  const busy = useSignal(false);
  const error = useSignal('');
  async function run(e: SubmitEvent, action: (form: FormData) => Promise<void>) {
    e.preventDefault();
    busy.value = true;
    error.value = '';
    try {
      await action(new FormData(e.currentTarget as HTMLFormElement));
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  return { busy, error, run };
}

interface PageProps {
  title: string;
  onSubmit: (e: SubmitEvent) => void;
  children: ComponentChildren;
}

function Page({ title, onSubmit, children }: PageProps) {
  return (
    <main class="sign-in">
      <form onSubmit={onSubmit}>
        <img src="/icon.svg" alt="" width="44" height="44" />
        <h1>{title}</h1>
        {children}
      </form>
    </main>
  );
}

function PasswordInput({ label, isNew }: { label: string; isNew: boolean }) {
  return (
    <label>
      {label}
      <input
        name="password"
        type="password"
        autocomplete={isNew ? 'new-password' : 'current-password'}
        minLength={isNew ? 8 : undefined}
        required
      />
      {isNew && <small>At least 8 characters</small>}
    </label>
  );
}

function Problem({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p class="error" role="alert">
      {text}
    </p>
  );
}
