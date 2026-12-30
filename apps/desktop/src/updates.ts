// Installs newer versions of the app itself, which GitHub builds. See windows.yml, mac.yml and
// linux.yml in .github/workflows.

import { app } from 'electron';
import updater from 'electron-updater';

const { autoUpdater } = updater;
const CHECK_EVERY = 4 * 60 * 60_000;
let downloaded = false;

/** Whether a newer version is only waiting for the app to end. */
export const ready = () => downloaded;

export function prepare(onReady: () => void) {
  if (!app.isPackaged) return;
  // Parts of a version cannot be loaded, because the newest one is always at the same address.
  autoUpdater.disableDifferentialDownload = true;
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
