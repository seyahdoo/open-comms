// The server whose page this app shows.

import { shell } from 'electron';

/** `OPEN_COMMS_SERVER` is for trying the app with another one. */
export const SERVER = new URL(process.env.OPEN_COMMS_SERVER ?? 'https://comms.seyahdoo.com').origin;

export function isServer(address: string): boolean {
  return URL.parse(address)?.origin === SERVER;
}

/** Opens a link in the browser, or in the program that is for it. */
export function openOutside(address: string) {
  // Others could start programs that nobody expects behind a link.
  const known = ['http:', 'https:', 'mailto:', 'tel:', 'otpauth:'];
  if (known.includes(URL.parse(address)?.protocol ?? '')) void shell.openExternal(address);
}
