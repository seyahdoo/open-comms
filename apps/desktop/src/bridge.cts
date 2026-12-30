// Runs in the page before anything else, and connects it with the app. What the two tell each other
// is in web/src/native.ts.

import { contextBridge, ipcRenderer } from 'electron';

const server = process.argv.find((a) => a.startsWith('--server='))?.slice('--server='.length);

if (location.origin === server) {
  contextBridge.exposeInMainWorld('openCommsApp', {
    postMessage: (text: string) => ipcRenderer.send('page', text),
    listen: (receive: (text: string) => void) => {
      ipcRenderer.on('app', (_, text: string) => receive(text));
    },
  });
}
