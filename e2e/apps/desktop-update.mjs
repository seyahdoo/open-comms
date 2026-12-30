// Tries whether the installed app (APP) replaces itself with a newer one, which is in
// apps/desktop/out-newer, and on Windows whether it can be removed again.
//
// The app for Linux cannot be told to look elsewhere after it was built. So it has to be one that
// already looks for updates at http://localhost:8098.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const APP = resolve(process.env.APP);
const desktop = join(import.meta.dirname, '../../apps/desktop');
const newer = join(desktop, 'out-newer');
const OPEN_COMMS_SERVER = 'http://localhost:8080';

const run = (program, ...args) => execFileSync(program, args, { encoding: 'utf8' }).trim();
const powershell = (script) => run('powershell', '-NoProfile', '-Command', script);

const windows = {
  settings: () => join(dirname(APP), 'resources/app-update.yml'),
  versionOf: () => powershell(`(Get-Item '${APP}').VersionInfo.ProductVersion`),
  isRunning: () => Number(powershell(`(Get-Process 'Open Comms' -ErrorAction SilentlyContinue).Count`)) > 0,
  start() {
    const app = spawn(APP, ['--hidden'], { env: { ...process.env, OPEN_COMMS_SERVER } });
    app.stderr.on('data', (text) => process.stderr.write(text));
  },
  startsWithComputer: () =>
    powershell(
      `(Get-ItemProperty HKCU:/Software/Microsoft/Windows/CurrentVersion/Run).'com.seyahdoo.opencomms'`,
    ).endsWith('--hidden'),
};

const bundle = APP.replace(/\/Contents\/.*/, '');
const LOG = '/tmp/open-comms.log';
const mac = {
  settings: () => join(bundle, 'Contents/Resources/app-update.yml'),
  versionOf: () => run('defaults', 'read', join(bundle, 'Contents/Info'), 'CFBundleShortVersionString'),
  isRunning: () => run('ps', '-axo', 'comm').split('\n').includes(APP),
  // As the Finder does. Otherwise it would have the permissions of this script instead of its own.
  start: () =>
    run('open', '--env', `OPEN_COMMS_SERVER=${OPEN_COMMS_SERVER}`, '--stderr', LOG, '--stdout', LOG, bundle, '--args', '--hidden'),
  startsWithComputer: () => run('sudo', 'sfltool', 'dumpbtm').includes('com.seyahdoo.opencomms'),
};

const entry = (folder) => join(homedir(), folder, 'com.seyahdoo.opencomms.desktop');
const linux = {
  versionOf: () => /^X-AppImage-Version=(.*)$/m.exec(run('sh', '-c', `cd /tmp && "${APP}" --appimage-extract '*.desktop' > /dev/null && cat squashfs-root/*.desktop`))[1],
  isRunning: () => run('ps', '-eo', 'args').includes('/open-comms --type=renderer'),
  start: windows.start,
  startsWithComputer: () =>
    existsSync(entry('.local/share/applications')) &&
    readFileSync(entry('.config/autostart'), 'utf8').includes(`Exec="${APP}" --hidden`),
};

const system = { win32: windows, darwin: mac, linux }[process.platform];

async function until(what, check, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await check()) return console.log(`ok   ${what}`);
    await sleep(1000);
  }
  if (system === mac) console.log(readFileSync(LOG, 'utf8'));
  throw new Error(`Waited in vain: ${what}, with version ${system.versionOf()}, running: ${system.isRunning()}`);
}

if (system !== linux) {
  const settings = system.settings();
  writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^url: .*/m, 'url: http://localhost:8098'));
}
// The signature is about this file too.
if (system === mac) createRequire(import.meta.url)(join(desktop, 'build/sign-mac.cjs')).sign(bundle, 'com.seyahdoo.opencomms');
createServer((request, answer) => {
  const file = join(newer, new URL(request.url, 'http://localhost').pathname);
  if (existsSync(file)) answer.end(readFileSync(file));
  else answer.writeHead(404).end();
}).listen(8098);

console.log(`     from ${system.versionOf()}`);
system.start();
await until('starts with the computer', system.startsWithComputer);
await until('is replaced by the newer version', () => existsSync(APP) && system.versionOf().startsWith('1.1.0'));
await until('starts again', system.isRunning);

if (system === windows) {
  powershell(`Stop-Process -Name 'Open Comms' -Force`);
  powershell(`Start-Process '${join(dirname(APP), 'Uninstall Open Comms.exe')}' /S -Wait`);
  await until('is removed', () => !existsSync(APP));
  await until('no longer starts with the computer', () => !system.startsWithComputer());
}
process.exit();
