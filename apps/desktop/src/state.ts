// What the app itself remembers. Everything else is kept by the page or the server.

import { app, type Rectangle } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface State {
  bounds?: Rectangle;
  maximized?: boolean;
  /** Whether it was already said that closing the window does not end the app. */
  toldAboutTray?: boolean;
  /** Whether the app was already set to start with the computer, which people can turn off again. */
  startsWithWindows?: boolean;
  /** Whether sharing a screen includes the sound, as chosen the last time. */
  shareSound?: boolean;
  /** Whether macOS already asked if the app may record the screen. */
  askedForScreen?: boolean;
  /** An update was installed in the background, and should not open the window. */
  stayHidden?: boolean;
}

const file = join(app.getPath('userData'), 'app.json');

function load(): State {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {}; // The first start.
  }
}

export const state: Readonly<State> = load();

export function remember(change: State) {
  Object.assign(state, change);
  try {
    writeFileSync(file, JSON.stringify(state));
  } catch (e) {
    console.warn('Could not save the state of the app:', e);
  }
}
