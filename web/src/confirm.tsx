// Parts of windows: sections that open, and asking for what it takes to do something important.

import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { api, type Confirmation, type Security } from './api';
import { Icon } from './icons';

interface SectionProps {
  title: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: () => ComponentChildren;
}

export function Section({ title, open, onToggle, children }: SectionProps) {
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
export function useAction() {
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

export function Problem({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p class="error" role="alert">
      {text}
    </p>
  );
}

/** How our account is secured, once it is loaded. */
export function useSecurity(run: (action: () => Promise<void>) => Promise<void>) {
  const security = useSignal<Security | null>(null);
  useEffect(() => void run(async () => void (security.value = await api.security())), []);
  return security;
}

/** Asks for what it takes to do something important. */
export function ConfirmInputs({ security, label }: { security: Security; label: string }) {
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

export const confirmationIn = (data: FormData): Confirmation => ({
  password: String(data.get('password')),
  code: data.has('code') ? String(data.get('code')) : undefined,
});
