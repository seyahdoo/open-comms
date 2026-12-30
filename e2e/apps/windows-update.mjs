// Tries whether the installed app for Windows (APP) replaces itself with a newer one, which is in
// apps/windows/out-newer, and whether it can be removed again.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { APP } = process.env;
const newer = join(import.meta.dirname, '../../apps/windows/out-newer');
const powershell = (script) =>
  execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim();
const versionOf = () => powershell(`(Get-Item '${APP}').VersionInfo.ProductVersion`);
const processes = () => powershell(`(Get-Process 'Open Comms' -ErrorAction SilentlyContinue).Count`);
const startsWithWindows = () =>
  powershell(`(Get-ItemProperty HKCU:/Software/Microsoft/Windows/CurrentVersion/Run).'com.seyahdoo.opencomms'`);

async function until(what, check, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await check()) return console.log(`ok   ${what}`);
    await sleep(1000);
  }
  throw new Error(`Waited in vain: ${what}, with version ${versionOf()} and ${processes()} processes`);
}

const settings = join(dirname(APP), 'resources/app-update.yml');
writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^url: .*/m, 'url: http://localhost:8098'));
createServer((request, answer) => {
  const file = join(newer, new URL(request.url, 'http://localhost').pathname);
  if (existsSync(file)) answer.end(readFileSync(file));
  else answer.writeHead(404).end();
}).listen(8098);

console.log(`     from ${versionOf()}`);
const app = spawn(APP, ['--hidden'], { env: { ...process.env, OPEN_COMMS_SERVER: 'http://localhost:8080' } });
app.stderr.on('data', (text) => process.stderr.write(text));
await until('starts with Windows', () => startsWithWindows().endsWith('--hidden'));
await until('is replaced by the newer version', () => existsSync(APP) && versionOf().startsWith('1.1.0'));
await until('starts again', () => Number(processes()) > 0);

powershell(`Stop-Process -Name 'Open Comms' -Force`);
powershell(`Start-Process '${join(dirname(APP), 'Uninstall Open Comms.exe')}' /S -Wait`);
await until('is removed', () => !existsSync(APP));
await until('no longer starts with Windows', () => !startsWithWindows());
process.exit();
