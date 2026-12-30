// Installs newer versions of the app itself, which GitHub builds. See .github/workflows/windows.yml.

import { app } from 'electron';
import updater from 'electron-updater';

const { autoUpdater } = updater;
const CHECK_EVERY = 4 * 60 * 60_000;
let downloaded = false;

/** Whether a newer version is only waiting for the app to end. */
export const ready = () => downloaded;

export function prepare(onReady: () => void) {
  if (!app.isPackaged) return;
  autoUpdater.on('update-downloaded', () => {
    downloaded = true;
    onReady();
  });
  // Without it, a computer that is offline would show an error.
  autoUpdater.on('error', (e) => console.warn('Could not update:', e.message));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  void check();
  setInterval(check, CHECK_EVERY);
}

/** Ends the app, and starts the new one. */
export const install = () => autoUpdater.quitAndInstall(true, true);
