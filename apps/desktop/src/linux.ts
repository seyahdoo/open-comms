// Puts the app into the menu of a Linux desktop. The app is a single file that people download, so
// nothing else does that. Desktops ignore the entries once that file is gone.

import { app } from 'electron';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HIDDEN, ID, NAME, QUIT } from './system.js';

const data = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
const menuEntry = join(data, 'applications', `${ID}.desktop`);
const icon = join(data, 'icons/hicolor/512x512/apps', `${ID}.png`);
const loginEntry = join(app.getPath('appData'), 'autostart', `${ID}.desktop`);

/** The downloaded file. What runs is a copy of what is inside it. */
const file = process.env.APPIMAGE ?? process.execPath;

/** See https://specifications.freedesktop.org/desktop-entry-spec/latest/ for both. */
const escape = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
const command = (argument = '') =>
  escape(`"${file.replace(/["`$\\]/g, '\\$&')}" ${argument}`.trim()).replaceAll('%', '%%');

function describe(argument?: string): string {
  return `[Desktop Entry]
Type=Application
Name=${NAME}
Comment=Text and voice channels
Exec=${command(argument)}
TryExec=${escape(file)}
Icon=${escape(icon)}
Categories=Network;InstantMessaging;
StartupWMClass=${ID}
Actions=quit;

[Desktop Action quit]
Name=Quit
Exec=${command(QUIT)}
`;
}

function write(path: string, text: string) {
  try {
    if (existsSync(path) && readFileSync(path, 'utf8') === text) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  } catch (e) {
    console.warn('Could not write', path, e);
  }
}

/** Also after the file was moved. */
export function addToMenu() {
  try {
    mkdirSync(dirname(icon), { recursive: true });
    copyFileSync(join(process.resourcesPath, 'icon-512.png'), icon);
  } catch (e) {
    console.warn('Could not save the icon:', e);
  }
  write(menuEntry, describe());
  if (startsAtLogin()) setStartsAtLogin(true);
}

/** Desktops with a list of such programs turn them off with `Hidden`. */
export const startsAtLogin = () =>
  existsSync(loginEntry) && !/^(Hidden=true|X-GNOME-Autostart-enabled=false)/m.test(readFileSync(loginEntry, 'utf8'));

export function setStartsAtLogin(on: boolean) {
  if (on) write(loginEntry, describe(HIDDEN));
  else rmSync(loginEntry, { force: true });
}

/** The app brings some libraries. The browser that opens a link should use those of the system. */
export function forgetLibraries() {
  delete process.env.LD_LIBRARY_PATH;
}
