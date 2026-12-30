// Starting the app with the computer.

import { app } from 'electron';
import * as linux from './linux.js';
import { HIDDEN, LINUX, MAC } from './system.js';

const settings = { args: [HIDDEN] };

export const startsAtLogin = () =>
  LINUX ? linux.startsAtLogin() : app.getLoginItemSettings(settings).openAtLogin;

export function setStartsAtLogin(on: boolean) {
  if (LINUX) linux.setStartsAtLogin(on);
  else app.setLoginItemSettings({ ...settings, openAtLogin: on });
}

export const wasOpenedAtLogin = () =>
  process.argv.includes(HIDDEN) || (MAC && app.getLoginItemSettings().wasOpenedAtLogin);
