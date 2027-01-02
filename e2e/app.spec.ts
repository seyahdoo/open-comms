import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { type Browser, type BrowserContext, chromium, expect, type Locator, type Page, test } from '@playwright/test';

const PASSWORD = 'correct horse battery';
/** For buttons that have to be held. */
const HELD = { delay: 800 };
const unique = () => Math.random().toString(36).slice(2, 8);

// Playwright leaves these open, and then their users would stay in the voice channel.
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

let inviter: BrowserContext | undefined;
test.afterAll(() => inviter?.close());

/** Runs a command of the server's administrator. */
function command(...args: string[]): string {
  const compose = '--env-file .env --env-file e2e/test.env -p open-comms-test';
  return execFileSync(
    'docker',
    ['compose', ...compose.split(' '), 'exec', '-T', 'app', 'open-comms', ...args],
    { cwd: '..', encoding: 'utf8' },
  ).trim();
}

/** Lets someone manage the guild that everybody in these tests starts in. */
async function makeAdmin(user: { context: BrowserContext }) {
  const { id } = await (await user.context.request.get('/api/me')).json();
  const guild = await firstGuild(user.context);
  const url = `/api/guilds/${guild}/members/${id}/role`;
  expect((await inviter!.request.put(url, { data: { role: 'admin' } })).status()).toBe(204);
}

/** The first invite comes from the command line, the others from the account it made. */
async function newInvite(browser: Browser): Promise<string> {
  if (!inviter) {
    const name = `inviter-${unique()}`;
    const context = await browser.newContext();
    const made = await context.request.post('/api/register', {
      data: { name, password: PASSWORD, invite: command('invite') },
    });
    expect(made.status()).toBe(201);
    command('make-owner', name);
    inviter = context;
  }
  return inviteTo(inviter, await firstGuild(inviter));
}

/** The guild that everybody in these tests starts in. */
async function firstGuild(context: BrowserContext): Promise<string> {
  return (await (await context.request.get('/api/guilds')).json())[0].id;
}

async function inviteTo(context: BrowserContext, guild: string): Promise<string> {
  const response = await context.request.post(`/api/guilds/${guild}/invites`);
  expect(response.status()).toBe(201);
  return (await response.json()).code;
}

/** Opens the app in a browser profile of its own, signed in as a new user. */
async function newUser(browser: Browser, prefix: string) {
  const context = await browser.newContext();
  contexts.push(context);
  await context.addInitScript(() => {
    // The microphone of the test browser beeps, which would be taken out as noise.
    if (!localStorage.getItem('sound-settings')) {
      const off = { mode: 'open', noise: 'basic', ducking: false };
      localStorage.setItem('sound-settings', JSON.stringify(off));
    }
    // Keep the connections, so tests can check what really arrives.
    const w = window as any;
    w.connections = [];
    const Original = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Original {
      constructor(config?: RTCConfiguration) {
        super(config);
        w.connections.push(this);
      }
    };
    // Stands in for the screen picker, which cannot be automated: a green picture and a tone.
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
      const draw = canvas.getContext('2d')!;
      let n = 0;
      setInterval(() => {
        draw.fillStyle = '#00c000';
        draw.fillRect(0, 0, 1280, 720);
        draw.fillStyle = '#fff';
        draw.fillRect((n++ * 8) % 1280, 0, 8, 40);
      }, 50);
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const out = audio.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      const stream = canvas.captureStream(20);
      stream.addTrack(out.stream.getAudioTracks()[0]!);
      return stream;
    };
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const name = `${prefix}-${unique()}`;
  await page.goto(`/#invite=${await newInvite(browser)}`);
  await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible();
  // Only from here on: asking "am I signed in?" before is answered with an expected 401.
  page.on('console', (m) => m.type() === 'error' && errors.push(`${m.text()} ${m.location().url}`));
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('button', { name: 'general' })).toBeVisible();
  return { page, name, context, errors };
}

type Person = Awaited<ReturnType<typeof newUser>>;

const message = (page: Page, text: string) =>
  page.locator('article').filter({ has: page.getByText(text, { exact: true }) }).last();

async function say(page: Page, text: string) {
  const box = page.getByRole('textbox', { name: /^Message (?!edit)/ });
  await box.fill(text);
  // Enter does nothing while the message before is on its way.
  await expect(page.getByRole('button', { name: 'Send', exact: true }).last()).toBeEnabled();
  await box.press('Enter');
}

async function reply(page: Page, to: string, text: string) {
  const own = message(page, to).locator('.message-own').first();
  await own.hover();
  await own.getByRole('button', { name: 'Reply' }).click();
  const box = page.getByRole('textbox', { name: /^Reply to/ });
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toBeHidden();
}

async function openMenu(page: Page, text: string) {
  const own = message(page, text).locator('.message-own').first();
  await own.hover();
  await own.getByRole('button', { name: 'More', exact: true }).click();
}

/** Chooses an action from the menu of a message. */
async function act(page: Page, text: string, action: string) {
  await openMenu(page, text);
  await page.locator('.menu-list').getByRole('button', { name: action, exact: true }).click();
}

/** Sound energy received so far, per incoming audio track. */
const heard = (page: Page) =>
  page.evaluate(async () => {
    const energy: number[] = [];
    for (const pc of (window as any).connections as RTCPeerConnection[]) {
      if (pc.connectionState === 'closed') continue;
      (await pc.getStats()).forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio') energy.push(s.totalAudioEnergy ?? 0);
      });
    }
    return energy;
  });

async function expectNewSound(page: Page, tracks: number) {
  await expect
    .poll(async () => {
      // Anew each time, because the end of a beep from before can still arrive. There is one per second.
      const before = await heard(page);
      await page.waitForTimeout(1300);
      const now = await heard(page);
      return now.filter((e, i) => e > (before[i] ?? 0) + 1e-6).length;
    })
    .toBe(tracks);
}

async function joinVoice(page: Page, channel = 'Lounge') {
  await page.getByRole('button', { name: channel, exact: true }).first().click();
  await page.getByRole('button', { name: 'Join voice' }).click(HELD);
  await expect(page.locator('.voice-status strong')).toHaveText('Connected');
}

/** The ping is there, and a slow one would not run into the buttons. */
async function expectPing(bar: Locator) {
  const ping = bar.locator('.ping');
  await expect(ping).toHaveText(/^[1-9]\d* ms$/);
  await ping.evaluate((e) => (e.textContent = '1234 ms'));
  const text = (await ping.boundingBox())!;
  const button = (await bar.getByRole('button', { name: 'Mute', exact: true }).boundingBox())!;
  expect(text.x + text.width).toBeLessThanOrEqual(button.x);
}

test('accounts need the right password', async ({ browser }) => {
  const ada = await newUser(browser, 'ada');
  await ada.page.getByRole('button', { name: 'Sign out' }).click();
  await ada.page.getByLabel('Name').fill(ada.name);
  await ada.page.getByLabel('Password').fill('wrong password');
  await ada.page.getByRole('button', { name: 'Sign in' }).click();
  await expect(ada.page.getByRole('alert')).toHaveText('Wrong name or password');
  await ada.page.getByLabel('Password').fill(PASSWORD);
  await ada.page.getByRole('button', { name: 'Sign in' }).click();
  await expect(ada.page.getByRole('button', { name: 'general' })).toBeVisible();

  await ada.page.reload();
  await expect(ada.page.getByRole('button', { name: `Account: ${ada.name}` })).toBeVisible();

  const other = await browser.newContext();
  const taken = await other.request.post('/api/register', {
    data: { name: ada.name.toUpperCase(), password: PASSWORD, invite: await newInvite(browser) },
  });
  expect(taken.status()).toBe(409);
  expect((await other.request.get('/api/channels')).status()).toBe(401);
});

test('an account needs an invite, which works once', async ({ browser }) => {
  const ada = await newUser(browser, 'ada');
  expect(ada.page.url()).not.toContain('invite');
  await makeAdmin(ada);
  await ada.page.getByRole('button', { name: 'Invite', exact: true }).click();
  await ada.page.getByRole('button', { name: 'Create link' }).click();
  const link = await ada.page.getByLabel('Invite link').inputValue();

  const context = await browser.newContext();
  contexts.push(context);
  const register = (name: string, invite?: string) =>
    context.request.post('/api/register', { data: { name, password: PASSWORD, invite } });
  const guild = await firstGuild(ada.context);
  expect((await context.request.post(`/api/guilds/${guild}/invites`)).status()).toBe(401);
  expect((await register(`x-${unique()}`)).status()).toBe(403);
  expect((await register(`x-${unique()}`, 'made-up')).status()).toBe(403);

  // The whole link can be pasted, and a taken name does not use up the invite.
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: 'I have an invite' }).click();
  await page.getByLabel('Invite').fill(link);
  await page.getByLabel('Name').fill(ada.name);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('alert')).toHaveText('That name is already taken');
  await page.getByLabel('Name').fill(`bob-${unique()}`);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('button', { name: 'general' })).toBeVisible();
  expect((await register(`x-${unique()}`, link.split('#invite=')[1])).status()).toBe(403);

  // Of two people using one invite at the same moment, only one gets in.
  const code = await newInvite(browser);
  const both = await Promise.all([1, 2].map(() => register(`race-${unique()}`, code)));
  expect(both.map((r) => r.status()).sort()).toEqual([201, 403]);
});

test('messages, nested replies and reactions appear live for others', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const id = unique();
  await say(ada.page, `hello ${id}`);
  await expect(message(bob.page, `hello ${id}`)).toContainText(ada.name);

  await reply(bob.page, `hello ${id}`, `first ${id}`);
  // Hidden inside the message until opened.
  const toggle = message(ada.page, `hello ${id}`).getByRole('button', { name: '1 reply' });
  await expect(toggle).toBeVisible();
  await expect(ada.page.getByText(`first ${id}`)).toBeHidden();
  await toggle.click();
  await reply(ada.page, `first ${id}`, `second ${id}`);

  // Bob's thread is already open and nests the reply under the one it answers.
  await expect(message(bob.page, `first ${id}`).locator('article')).toContainText(`second ${id}`);
  await message(bob.page, `hello ${id}`).getByRole('button', { name: '2 replies' }).click();
  await expect(bob.page.getByText(`second ${id}`)).toBeHidden();

  const own = message(ada.page, `hello ${id}`).locator('.message-own').first();
  await own.hover();
  await own.getByRole('button', { name: 'Add reaction' }).click();
  await ada.page.getByRole('button', { name: '🎉', exact: true }).click();
  const chip = message(bob.page, `hello ${id}`).getByRole('button', { name: '🎉 1' });
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await chip.click();
  const both = message(ada.page, `hello ${id}`).getByRole('button', { name: '🎉 2' });
  await expect(both).toHaveAttribute('aria-pressed', 'true');
  await both.click();
  await expect(message(bob.page, `hello ${id}`).getByRole('button', { name: '🎉 1' })).toBeVisible();
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('authors can edit and delete their messages, others cannot', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const id = unique();
  for (const { page } of [ada, bob]) page.on('dialog', (d) => d.accept());

  await say(ada.page, `tpyo ${id}`);
  await act(ada.page, `tpyo ${id}`, 'Edit');
  const box = ada.page.getByRole('textbox', { name: 'Edit message' });
  await expect(box).toHaveValue(`tpyo ${id}`);
  await expect(box).toBeInViewport({ ratio: 1 });
  await box.fill(`typo ${id}`);
  await box.press('Enter');
  await expect(message(bob.page, `typo ${id}`)).toContainText('edited');
  await openMenu(bob.page, `typo ${id}`);
  await expect(bob.page.getByRole('button', { name: 'Pin', exact: true })).toBeVisible();
  await expect(bob.page.getByRole('button', { name: /^(Edit|Delete)$/ })).toHaveCount(0);
  await bob.page.keyboard.press('Escape');

  // With a reply below it, a deleted message leaves a marker. Without one, it is gone.
  await reply(bob.page, `typo ${id}`, `answer ${id}`);
  await act(ada.page, `typo ${id}`, 'Delete');
  await expect(bob.page.getByText(`typo ${id}`)).toHaveCount(0);
  const marked = bob.page.locator('article').filter({ hasText: `answer ${id}` }).first();
  await expect(marked).toContainText('Message deleted');
  await act(bob.page, `answer ${id}`, 'Delete');
  for (const { page } of [ada, bob]) {
    await expect(page.getByText(id)).toHaveCount(0);
    await expect(page.getByText('Message deleted')).toHaveCount(0);
  }
  await bob.page.reload();
  await expect(bob.page.getByRole('textbox', { name: /^Message #/ })).toBeVisible();
  await expect(bob.page.getByText('Message deleted')).toHaveCount(0);

  const channels = await (await ada.context.request.get('/api/channels')).json();
  const text = channels.find((c: { kind: string }) => c.kind === 'text').id;
  const post = { data: { body: `mine ${id}` } };
  const mine = await (await ada.context.request.post(`/api/channels/${text}/messages`, post)).json();
  const url = `/api/messages/${mine.id}`;
  expect((await bob.context.request.patch(url, { data: { body: 'x' } })).status()).toBe(403);
  expect((await bob.context.request.delete(url)).status()).toBe(403);
  expect((await ada.context.request.delete(url)).status()).toBe(204);
  expect((await ada.context.request.delete(url)).status()).toBe(404);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('changing the password signs out other devices', async ({ browser }) => {
  const { page, name } = await newUser(browser, 'ada');
  const second = await browser.newContext();
  contexts.push(second);
  const other = await second.newPage();
  await other.goto('/');
  await other.getByLabel('Name').fill(name);
  await other.getByLabel('Password').fill(PASSWORD);
  await other.getByRole('button', { name: 'Sign in' }).click();
  await expect(other.getByRole('button', { name: 'general' })).toBeVisible();

  await page.getByRole('button', { name: `Account: ${name}` }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Password', exact: true }).click();
  await dialog.getByLabel('Current password').fill('not my password');
  await dialog.getByLabel('New password').fill('an even better one');
  await dialog.getByRole('button', { name: 'Change password' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('The current password is wrong');
  await dialog.getByLabel('Current password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Change password' }).click();
  await expect(dialog).toBeHidden();

  await expect(other.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'general' })).toBeVisible();
});

test('devices are listed and can be signed out from afar', async ({ browser }) => {
  const { page, name, context, errors } = await newUser(browser, 'ada');
  const signIn = async (userAgent?: string) => {
    const other = await browser.newContext({ userAgent });
    contexts.push(other);
    const tab = await other.newPage();
    await tab.goto('/');
    await tab.getByLabel('Name').fill(name);
    await tab.getByLabel('Password').fill(PASSWORD);
    await tab.getByRole('button', { name: 'Sign in' }).click();
    await expect(tab.getByRole('button', { name: 'general' })).toBeVisible();
    return tab;
  };
  const phone = await signIn(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  );
  const laptop = await signIn(
    'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  );

  await page.getByRole('button', { name: `Account: ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Account' });
  await dialog.getByRole('button', { name: 'Devices' }).click();
  const devices = dialog.locator('.devices li');
  await expect(devices).toHaveCount(3);
  await expect(devices.first()).toContainText('This device');
  await expect(devices.first().getByRole('button')).toHaveCount(0);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/devices.png` });

  // Someone else cannot sign them out, or see them.
  const bob = await newUser(browser, 'bob');
  const all = await (await context.request.get('/api/devices')).json();
  const { id } = all.find((d: { browser: string }) => d.browser.includes('iPhone'));
  expect((await bob.context.request.delete(`/api/devices/${id}`)).status()).toBe(404);
  expect(await (await bob.context.request.get('/api/devices')).json()).toHaveLength(1);

  await dialog.getByRole('button', { name: 'Sign out Safari on iPhone' }).click();
  await expect(phone.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(devices).toHaveCount(2);
  await expect(laptop.getByRole('button', { name: 'general' })).toBeVisible();

  await expect(devices.last()).toContainText('Firefox on Linux');
  await dialog.getByRole('button', { name: 'Sign out all others' }).click();
  await expect(laptop.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(devices).toHaveCount(1);
  await page.reload();
  await expect(page.getByRole('button', { name: 'general' })).toBeVisible();
  expect(errors).toEqual([]);
});

/** Opens a part of the account window. */
async function openAccount(page: Page, name: string, section: string) {
  await page.getByRole('button', { name: `Account: ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Account' });
  await dialog.getByRole('button', { name: section }).click();
  return dialog;
}

test('whoever runs the server can make a link for a forgotten password', async ({ browser }) => {
  const [ada, bob, eve] = await Promise.all(['ada', 'bob', 'eve'].map((n) => newUser(browser, n)));
  command('make-runner', ada!.name);
  await ada!.page.reload();
  const dialog = await openAccount(ada!.page, ada!.name, 'Reset someone');
  await dialog.getByLabel('Their name').fill(bob!.name.toUpperCase());
  await dialog.getByLabel('Your own password').fill('not my password');
  await dialog.getByRole('button', { name: 'Create reset link' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('The current password is wrong');
  await dialog.getByLabel('Your own password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Create reset link' }).click();
  const link = await dialog.getByLabel('Reset link').inputValue();
  if (process.env.SHOTS) await ada!.page.screenshot({ path: `${process.env.SHOTS}/reset-link.png` });

  // Others cannot do this, and it is not a way around the own password.
  const ask = (context: BrowserContext, name: string) =>
    context.request.post('/api/resets', { data: { name, password: PASSWORD } });
  expect((await ask(eve!.context, bob!.name)).status()).toBe(403);
  expect((await ask(ada!.context, ada!.name)).status()).toBe(400);
  expect((await ask(ada!.context, 'nobody-here')).status()).toBe(404);
  await openAccount(eve!.page, eve!.name, 'Password');
  await expect(eve!.page.getByRole('button', { name: 'Reset someone' })).toHaveCount(0);

  // It also works in a browser where someone else is signed in.
  await eve!.page.goto(link);
  await expect(eve!.page.getByText(`For the account ${bob!.name}`)).toBeVisible();
  if (process.env.SHOTS) await eve!.page.screenshot({ path: `${process.env.SHOTS}/reset.png` });
  await eve!.page.getByLabel('New password').fill('a brand new one');
  await eve!.page.getByRole('button', { name: 'Set new password' }).click();
  await expect(eve!.page.getByRole('button', { name: `Account: ${bob!.name}` })).toBeVisible();
  expect(eve!.page.url()).not.toContain('reset');
  await expect(bob!.page.getByRole('button', { name: 'Sign in' })).toBeVisible();

  // Once, and only the newest one.
  await bob!.page.goto(link);
  await expect(bob!.page.getByText('This link was used already')).toBeVisible();
  const again = { data: { code: link.split('#reset=')[1], password: 'yet another one' } };
  expect((await bob!.context.request.post('/api/resets/use', again)).status()).toBe(403);
  const codes: string[] = [];
  for (let i = 0; i < 2; i++) codes.push((await (await ask(ada!.context, bob!.name)).json()).code);
  const check = async (code: string) =>
    (await bob!.context.request.post('/api/resets/check', { data: { code } })).status();
  expect([await check(codes[0]!), await check(codes[1]!)]).toEqual([403, 200]);
  await bob!.page.getByRole('button', { name: 'Cancel' }).click();
  await bob!.page.getByLabel('Name').fill(bob!.name);
  await bob!.page.getByLabel('Password').fill('a brand new one');
  await bob!.page.getByRole('button', { name: 'Sign in' }).click();
  await expect(bob!.page.getByRole('button', { name: 'general' })).toBeVisible();
});

test('a recovery code replaces a forgotten password, once', async ({ browser }) => {
  const { page, name, context } = await newUser(browser, 'ada');
  const dialog = await openAccount(page, name, 'Recovery codes');
  await expect(dialog.getByText('You have none yet')).toBeVisible();
  await dialog.getByLabel('Current password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Create recovery codes' }).click();
  await expect(dialog.locator('.codes li')).toHaveCount(8);
  const codes = await dialog.locator('.codes li').allTextContents();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/codes.png` });

  const other = await browser.newContext();
  contexts.push(other);
  // Also while the name is locked because someone was guessing.
  const guess = { data: { name, password: 'wrong' } };
  for (let i = 0; i < 11; i++) await other.request.post('/api/login', guess);
  expect((await other.request.post('/api/login', guess)).status()).toBe(429);
  const tab = await other.newPage();
  await tab.goto('/');
  await tab.getByRole('button', { name: 'Forgot password?' }).click();
  await tab.getByLabel('Name').fill(name);
  await tab.getByLabel('Recovery code').fill('0000-0000-0000-0000');
  await tab.getByLabel('New password').fill('a brand new one');
  if (process.env.SHOTS) await tab.screenshot({ path: `${process.env.SHOTS}/forgot.png` });
  await tab.getByRole('button', { name: 'Set new password' }).click();
  await expect(tab.getByRole('alert')).toHaveText('Wrong name or recovery code');
  await tab.getByLabel('Recovery code').fill(codes[3]!.toUpperCase().replaceAll('-', ' '));
  await tab.getByRole('button', { name: 'Set new password' }).click();
  await expect(tab.getByRole('button', { name: 'general' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();

  const recover = async (code: string) => {
    const data = { name, code, password: 'yet another one' };
    return (await context.request.post('/api/recover', { data })).status();
  };
  expect(await recover(codes[3]!)).toBe(401);
  const left = await (await other.request.get('/api/me/security')).json();
  expect(left.recovery_codes).toBe(7);
  // Two at the same time get in once.
  expect((await Promise.all([1, 2].map(() => recover(codes[0]!)))).sort()).toEqual([200, 401]);
});

/** What an authenticator app shows, now or some steps of 30 seconds away. */
function codeOf(secret: string, away = 0): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigInt64BE(BigInt(Math.floor(Date.now() / 30_000) + away));
  const hash = createHmac('sha1', key).update(step).digest();
  const number = hash.readUInt32BE(hash[19]! & 0xf) & 0x7fffffff;
  return String(number % 1_000_000).padStart(6, '0');
}

test('two-factor sign-in takes a code on top of the password', async ({ browser }) => {
  // Every code works once, so this goes from the previous one to the next. That takes some
  // time within one step.
  const left = 30_000 - (Date.now() % 30_000);
  if (left < 15_000) await new Promise((done) => setTimeout(done, left + 100));

  const { page, name, context } = await newUser(browser, 'ada');
  const dialog = await openAccount(page, name, 'Two-factor sign-in');
  await dialog.getByLabel('Current password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Set up' }).click();
  await expect(dialog.getByRole('img', { name: 'QR code' })).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/second-setup.png` });
  if (process.env.SHOTS) await dialog.locator('.qr').screenshot({ path: `${process.env.SHOTS}/qr.png` });
  const secret = (await dialog.locator('.secret').innerText()).replaceAll(' ', '');
  const uri = await dialog.getByRole('link').getAttribute('href');
  expect(uri).toBe(`otpauth://totp/Open%20Comms:${name}?secret=${secret}&issuer=Open%20Comms`);
  // Not on before a code has proven that the app works.
  const security = async () => (await context.request.get('/api/me/security')).json();
  expect((await security()).second_factor).toBe(false);
  await dialog.getByRole('textbox', { name: 'Code' }).fill(codeOf(secret, 100));
  await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('That code is wrong');
  await dialog.getByRole('textbox', { name: 'Code' }).fill(codeOf(secret, -1));
  await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(dialog.locator('.codes li')).toHaveCount(8);
  const recovery = await dialog.locator('.codes li').allTextContents();
  expect(await security()).toEqual({ recovery_codes: 8, second_factor: true });

  // The password alone does not sign in.
  const other = await browser.newContext();
  contexts.push(other);
  const login = (data: object) => other.request.post('/api/login', { data: { name, ...data } });
  const half = await login({ password: PASSWORD });
  expect(await half.json()).toEqual({ second_factor: true });
  expect(half.headers()['set-cookie']).toBeUndefined();
  expect((await login({ password: 'wrong', code: codeOf(secret) })).status()).toBe(401);
  expect((await login({ password: PASSWORD, code: '' })).status()).toBe(400);
  expect((await login({ password: PASSWORD, code: codeOf(secret, -1) })).status()).toBe(400);

  const tab = await other.newPage();
  const signIn = async (password = PASSWORD) => {
    await tab.goto('/');
    await tab.getByLabel('Name').fill(name);
    await tab.getByLabel('Password').fill(password);
    await tab.getByRole('button', { name: 'Sign in' }).click();
  };
  await signIn();
  if (process.env.SHOTS) await tab.screenshot({ path: `${process.env.SHOTS}/second-code.png` });
  await tab.getByLabel('Code').fill(codeOf(secret));
  await tab.getByRole('button', { name: 'Continue' }).click();
  await expect(tab.getByRole('button', { name: 'general' })).toBeVisible();
  // Used up, also for someone who watched it being typed.
  expect((await login({ password: PASSWORD, code: codeOf(secret) })).status()).toBe(400);

  // A recovery code stands in for the app.
  await tab.getByRole('button', { name: 'Sign out' }).click();
  await signIn();
  await tab.getByRole('button', { name: 'Use a recovery code instead' }).click();
  await tab.getByLabel('Recovery code').fill(recovery[0]!);
  await tab.getByRole('button', { name: 'Continue' }).click();
  await expect(tab.getByRole('button', { name: 'general' })).toBeVisible();
  expect((await login({ password: PASSWORD, code: recovery[0] })).status()).toBe(400);

  // Or for the password, but two of them do not replace both.
  const recover = (second_factor?: string) =>
    other.request.post('/api/recover', {
      data: { name, code: recovery[1], password: 'a brand new one', second_factor },
    });
  expect(await (await recover()).json()).toEqual({ second_factor: true });
  expect((await recover(recovery[2])).status()).toBe(400);
  expect((await security()).recovery_codes).toBe(7);
  await tab.getByRole('button', { name: 'Sign out' }).click();
  await tab.getByRole('button', { name: 'Forgot password?' }).click();
  await tab.getByLabel('Name').fill(name);
  await tab.getByLabel('Recovery code').fill(recovery[1]!);
  await tab.getByLabel('New password').fill('a brand new one');
  await tab.getByRole('button', { name: 'Set new password' }).click();
  // Until this step shows, "Code" would also find the field for the recovery code.
  await expect(tab.getByRole('heading', { name: 'Confirm that it is you' })).toBeVisible();
  await expect(tab.getByRole('button', { name: 'Use a recovery code instead' })).toHaveCount(0);
  await tab.getByLabel('Code').fill(codeOf(secret, 1));
  await tab.getByRole('button', { name: 'Continue' }).click();
  await expect(tab.getByRole('button', { name: 'general' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();

  // Turning it off takes both as well.
  const account = await openAccount(tab, name, 'Two-factor sign-in');
  await account.getByLabel('Current password').fill('a brand new one');
  await account.getByLabel('Code').fill('123');
  await account.getByRole('button', { name: 'Turn off' }).click();
  await expect(account.getByRole('alert')).toHaveText('That code is wrong');
  if (process.env.SHOTS) await tab.screenshot({ path: `${process.env.SHOTS}/second-off.png` });
  await account.getByLabel('Code').fill(recovery[2]!);
  await account.getByRole('button', { name: 'Turn off' }).click();
  await expect(account.getByRole('button', { name: 'Set up' })).toBeVisible();
  expect((await login({ password: 'a brand new one' })).headers()['set-cookie']).toBeTruthy();
});

test('a reset link leaves two-factor sign-in on, unless the phone is lost', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  command('make-runner', ada.name);
  const enable = async () => {
    const post = { data: { password: PASSWORD } };
    const setup = await bob.context.request.post('/api/me/second-factor/setup', post);
    const { secret } = await setup.json();
    const put = { data: { code: codeOf(secret, -1) } };
    const on = await bob.context.request.put('/api/me/second-factor', put);
    expect(on.status()).toBe(200);
    return secret as string;
  };
  const secret = await enable();
  await ada.page.reload();
  const linkFor = async (lost: boolean) => {
    const dialog = await openAccount(ada.page, ada.name, 'Reset someone');
    await dialog.getByLabel('Their name').fill(bob.name);
    if (lost) await dialog.getByLabel('They also lost').check();
    if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/reset-form.png` });
    await dialog.getByLabel('Your own password').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Create reset link' }).click();
    const link = await dialog.getByLabel('Reset link').inputValue();
    await dialog.getByRole('button', { name: 'Close' }).click();
    return link;
  };
  const choose = async (link: string, password: string) => {
    await bob.page.goto(link);
    await bob.page.getByLabel('New password').fill(password);
    await bob.page.getByRole('button', { name: 'Set new password' }).click();
  };
  const inside = bob.page.getByRole('button', { name: `Account: ${bob.name}` });

  await choose(await linkFor(false), 'a brand new one');
  await expect(bob.page.getByLabel('Code')).toBeVisible();
  expect((await bob.context.request.get('/api/me')).status()).toBe(401);
  await bob.page.getByLabel('Code').fill(codeOf(secret));
  await bob.page.getByRole('button', { name: 'Continue' }).click();
  await expect(inside).toBeVisible();

  await choose(await linkFor(true), 'yet another one');
  await expect(inside).toBeVisible();
  const security = await (await bob.context.request.get('/api/me/security')).json();
  expect(security.second_factor).toBe(false);

  // The command on the server is the last way back in.
  const post = { data: { password: 'yet another one' } };
  const setup = await bob.context.request.post('/api/me/second-factor/setup', post);
  const code = codeOf((await setup.json()).secret);
  await bob.context.request.put('/api/me/second-factor', { data: { code } });
  const printed = command('reset-password', bob.name);
  expect(printed).toContain('Two-factor sign-in is now off');
  const password = /: (\w+)/.exec(printed)![1];
  const login = await bob.context.request.post('/api/login', { data: { name: bob.name, password } });
  expect(await login.json()).toMatchObject({ name: bob.name });
});

test('guessing passwords is stopped', async ({ browser }) => {
  const { context, name } = await newUser(browser, 'ada');
  const login = async (password: string) =>
    (await context.request.post('/api/login', { data: { name, password } })).status();
  for (let i = 0; i < 10; i++) expect(await login(`guess ${i}`)).toBe(401);
  expect(await login(PASSWORD)).toBe(429);
});

/** Creates a guild in the app, and returns its id. */
async function createGuild(user: { page: Page; context: BrowserContext }, name: string) {
  await user.page.getByRole('button', { name: 'Add a guild' }).click();
  const dialog = user.page.getByRole('dialog', { name: 'Add a guild' });
  await dialog.getByLabel('Guild name').fill(name);
  if (process.env.SHOTS) await user.page.screenshot({ path: `${process.env.SHOTS}/add-guild.png` });
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toBeHidden();
  await expect(user.page.getByRole('button', { name: `Guild: ${name}` })).toBeVisible();
  const guilds = await (await user.context.request.get('/api/guilds')).json();
  return guilds.find((g: { name: string }) => g.name === name).id as string;
}

test('a guild has its own channels, and people join it by invite', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const id = unique();
  const [name, renamed] = [`Chess ${id}`, `Go ${id}`];
  const guild = await createGuild(ada, name);
  // The same channel names as elsewhere, but not the same channels.
  await say(ada.page, `opening ${id}`);
  await ada.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await expect(ada.page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
  await expect(ada.page.getByRole('textbox', { name: /^Message #/ })).toBeVisible();
  await expect(ada.page.getByText(`opening ${id}`)).toHaveCount(0);
  await expect(bob.page.getByRole('button', { name, exact: true })).toHaveCount(0);

  // Bob has an account, so following the link only asks whether to join.
  await ada.page.getByRole('button', { name, exact: true }).click();
  await ada.page.getByRole('button', { name: 'Invite', exact: true }).click();
  await ada.page.getByRole('button', { name: 'Create link' }).click();
  const link = await ada.page.getByLabel('Invite link').inputValue();
  await ada.page.getByRole('button', { name: 'Close' }).click();
  await bob.page.goto(link);
  await bob.page.getByRole('dialog').getByRole('button', { name: 'Join' }).click();
  await expect(bob.page.getByRole('dialog')).toBeHidden();
  await expect(bob.page.getByText(`opening ${id}`)).toBeVisible();
  expect(bob.page.url()).not.toContain('invite');
  await say(bob.page, `answer ${id}`);
  await expect(message(ada.page, `answer ${id}`)).toContainText(bob.name);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/guild.png` });

  // The invite is used up. Someone who is in already does not use up another one.
  const join = (who: typeof ada, invite: string) =>
    who.context.request.post('/api/guilds/join', { data: { invite } });
  const cem = await newUser(browser, 'cem');
  expect((await join(cem, link.split('#invite=')[1]!)).status()).toBe(403);
  const second = await inviteTo(ada.context, guild);
  expect((await join(bob, second)).status()).toBe(200);
  expect((await join(cem, second)).status()).toBe(200);
  await expect(cem.page.getByRole('button', { name, exact: true })).toBeVisible();

  // News in a guild that is not open marks the guild.
  await bob.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await say(ada.page, `more ${id}`);
  const entry = bob.page.getByRole('button', { name, exact: true });
  await expect(entry).toHaveClass(/unread/);
  const read = bob.page.waitForResponse(/\/read$/);
  await entry.click();
  await expect(entry).not.toHaveClass(/unread/);
  await expect(bob.page.getByText(`more ${id}`)).toBeVisible();
  await read;

  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Guild' });
  await expect(settings.locator('.members > li')).toHaveText([ada.name, bob.name, cem.name].map((n) => new RegExp(n)));
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/guild-settings.png` });
  await settings.getByLabel('Guild name').fill(renamed);
  await settings.getByRole('button', { name: 'Rename' }).click();
  await expect(bob.page.getByRole('button', { name: `Guild: ${renamed}` })).toBeVisible();

  // Leaving goes back to another guild, on every device, and survives a reload.
  bob.page.on('dialog', (d) => d.accept());
  await bob.page.getByRole('button', { name: `Guild: ${renamed}` }).click();
  await bob.page.getByRole('button', { name: 'Leave guild' }).click();
  await expect(bob.page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
  await bob.page.reload();
  await expect(bob.page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
  await expect(bob.page.getByRole('button', { name: renamed, exact: true })).toHaveCount(0);

  // Without any guild left, the app says how to go on.
  await bob.page.getByRole('button', { name: 'Guild: Open Comms' }).click();
  await bob.page.getByRole('button', { name: 'Leave guild' }).click();
  await expect(bob.page.getByText('You are not in a guild')).toBeVisible();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/no-guild.png` });
  await bob.page.getByRole('button', { name: 'Create or join' }).click();
  await expect(bob.page.getByRole('dialog', { name: 'Add a guild' })).toBeVisible();
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('people outside a guild can neither see nor change anything in it', async ({ browser }) => {
  const [ada, eve] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'eve')]);
  const id = unique();
  // Everything that eve's app is told from here on.
  const told: string[] = [];
  eve.page.on('websocket', (ws) => ws.on('framereceived', (f) => told.push(String(f.payload))));
  await eve.page.reload();
  await expect(eve.page.getByRole('button', { name: 'general' })).toBeVisible();

  expect(told.join()).toContain('hello');

  const guild = await createGuild(ada, `Secret ${id}`);
  const adaId = (await (await ada.context.request.get('/api/me')).json()).id;
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const own = channels.filter((c: { guild_id: string }) => c.guild_id === guild);
  const text = own.find((c: { kind: string }) => c.kind === 'text').id;
  const voice = own.find((c: { kind: string }) => c.kind === 'voice').id;
  const post = async (body: string, parent_id?: string) =>
    (await ada.context.request.post(`/api/channels/${text}/messages`, { data: { body, parent_id } })).json();
  const root = await post(`plan ${id}`);
  await post(`detail ${id}`, root.id);
  await joinVoice(ada.page);
  await expectNoAccess();

  // Someone who was in the guild loses all of it by leaving, including a call.
  const invite = await inviteTo(ada.context, guild);
  expect((await eve.context.request.post('/api/guilds/join', { data: { invite } })).status()).toBe(200);
  await eve.page.getByRole('button', { name: `Secret ${id}`, exact: true }).click();
  await expect(eve.page.locator('.occupants li')).toHaveText([new RegExp(ada.name)]);
  await joinVoice(eve.page);
  await expect(ada.page.locator('.people li')).toHaveCount(2);
  const mine = await eve.context.request.post(`/api/channels/${text}/messages`, { data: { body: 'mine' } });
  const mineId = (await mine.json()).id;
  expect((await eve.context.request.delete(`/api/guilds/${guild}/members/me`)).status()).toBe(204);
  await expect(ada.page.locator('.people li')).toHaveCount(1);
  await expect(eve.page.locator('.voice-status')).toHaveCount(0);
  expect((await eve.context.request.delete(`/api/messages/${mineId}`)).status()).toBe(404);
  told.length = 0;
  await expectNoAccess();

  async function expectNoAccess() {
    const { request } = eve.context;
    const attempts = {
      history: request.get(`/api/channels/${text}/messages`),
      replies: request.get(`/api/messages/${root.id}/replies`),
      post: request.post(`/api/channels/${text}/messages`, { data: { body: 'x' } }),
      reply: request.post(`/api/channels/${text}/messages`, { data: { body: 'x', parent_id: root.id } }),
      edit: request.patch(`/api/messages/${root.id}`, { data: { body: 'x' } }),
      remove: request.delete(`/api/messages/${root.id}`),
      react: request.put(`/api/messages/${root.id}/reactions/${encodeURIComponent('👍')}`),
      unreact: request.delete(`/api/messages/${root.id}/reactions/${encodeURIComponent('👍')}`),
      channel: request.post('/api/channels', { data: { guild_id: guild, name: 'x', kind: 'text' } }),
      members: request.get(`/api/guilds/${guild}/members`),
      invite: request.post(`/api/guilds/${guild}/invites`),
      rename: request.patch(`/api/guilds/${guild}`, { data: { name: 'x' } }),
      invites: request.get(`/api/guilds/${guild}/invites`),
      cancel: request.delete(`/api/guilds/${guild}/invites`),
      role: request.put(`/api/guilds/${guild}/members/${adaId}/role`, { data: { role: 'member' } }),
      kick: request.delete(`/api/guilds/${guild}/members/${adaId}`),
      renameChannel: request.patch(`/api/channels/${text}`, { data: { name: 'x' } }),
      deleteChannel: request.delete(`/api/channels/${text}`),
      leave: request.delete(`/api/guilds/${guild}/members/me`),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      expect((await attempt).status(), name).toBe(404);
    }
    for (const list of ['guilds', 'channels']) {
      expect(await (await request.get(`/api/${list}`)).text()).not.toContain(guild);
    }
    // Not through live updates either, and the voice relay does not let her in.
    await post(`live ${id}`);
    const answers = await eve.page.evaluate(async (channel_id) => {
      const ws = new WebSocket(`ws://${location.host}/api/ws`);
      const received: string[] = [];
      ws.onmessage = (e) => received.push(e.data);
      await new Promise((done) => (ws.onopen = done));
      const mids = { mic: '0', screen: '1', screen_audio: '2' };
      ws.send(JSON.stringify({ type: 'voice_join', channel_id, sdp: '', mids, muted: true }));
      await new Promise((done) => setTimeout(done, 1500));
      ws.close();
      return received;
    }, voice);
    expect(answers.join()).toContain('That voice channel does not exist');
    for (const secret of [guild, text, voice, id]) {
      expect(answers.join(), secret).not.toContain(secret);
      expect(told.join(), secret).not.toContain(secret);
    }
  }
});

test('the owner and admins manage a guild, others cannot', async ({ browser }) => {
  const [ada, bob, cem] = (await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)))) as [
    Awaited<ReturnType<typeof newUser>>,
    Awaited<ReturnType<typeof newUser>>,
    Awaited<ReturnType<typeof newUser>>,
  ];
  const id = unique();
  const name = `Crew ${id}`;
  const guild = await createGuild(ada, name);
  const ids: Record<string, string> = {};
  for (const user of [ada, bob, cem]) {
    ids[user.name] = (await (await user.context.request.get('/api/me')).json()).id;
    user.page.on('dialog', (d) => d.accept());
    if (user === ada) continue;
    const invite = await inviteTo(ada.context, guild);
    await user.context.request.post('/api/guilds/join', { data: { invite } });
    await user.page.getByRole('button', { name, exact: true }).click();
    await expect(user.page.getByRole('button', { name: `Guild: ${name}` })).toBeVisible();
  }
  const base = `/api/guilds/${guild}`;
  const channels = async () =>
    (await (await ada.context.request.get('/api/channels')).json()).filter((c: any) => c.guild_id === guild);
  const text = (await channels()).find((c: any) => c.kind === 'text').id;
  const role = (who: typeof ada, of: typeof ada, role: string) =>
    who.context.request.put(`${base}/members/${ids[of.name]}/role`, { data: { role } });
  const kick = (who: typeof ada, whom: typeof ada) =>
    who.context.request.delete(`${base}/members/${ids[whom.name]}`);

  // An ordinary member sees no controls, and the server refuses as well.
  const { request } = bob.context;
  for (const attempt of [
    request.post(`${base}/invites`),
    request.get(`${base}/invites`),
    request.delete(`${base}/invites`),
    request.patch(base, { data: { name: 'x' } }),
    request.patch(base, { data: { everyone: ['invite'] } }),
    request.post(`${base}/groups`, { data: { name: 'x', permissions: ['manage_guild'] } }),
    request.post('/api/channels', { data: { guild_id: guild, name: 'x', kind: 'text' } }),
    request.patch(`/api/channels/${text}`, { data: { name: 'x' } }),
    request.delete(`/api/channels/${text}`),
    role(bob, bob, 'owner'),
    role(bob, cem, 'admin'),
    kick(bob, cem),
    kick(bob, ada),
  ]) {
    expect((await attempt).status()).toBe(403);
  }
  const add = bob.page.getByRole('button', { name: 'Add channel' });
  const invite = bob.page.getByRole('button', { name: 'Invite', exact: true });
  await expect(invite).toHaveCount(0);
  await expect(bob.page.getByRole('button', { name: 'Channel settings' })).toHaveCount(0);
  await bob.page.getByRole('button', { name: `Guild: ${name}` }).click();
  const bobs = bob.page.getByRole('dialog', { name: 'Guild' });
  await expect(bobs.locator('.members > li')).toHaveCount(3);
  await expect(bobs.getByRole('button', { name: /Manage|Rename/ })).toHaveCount(0);
  await expect(add).toHaveCount(0);
  await bobs.getByRole('button', { name: 'Close' }).click();

  // What the owner allows shows up right away.
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Guild' });
  await settings.getByRole('button', { name: 'Group: Everyone' }).click();
  await settings.getByLabel('Invite people').check();
  await expect(invite).toBeVisible();
  const fromCem = await inviteTo(cem.context, guild);
  await settings.getByLabel('Invite people').uncheck();
  await expect(invite).toHaveCount(0);
  expect((await cem.context.request.post(`${base}/invites`)).status()).toBe(403);
  await settings.getByRole('button', { name: `Manage ${bob.name}` }).click();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/roles.png` });
  await settings.getByRole('button', { name: 'Make admin' }).click();
  await expect(settings.locator('.members > li').filter({ hasText: bob.name })).toContainText('Admin');
  await expect(invite).toBeVisible();
  await bob.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await expect(add).toBeVisible();
  await bobs.getByRole('button', { name: 'Close' }).click();

  // Admins manage channels, but not the owner or roles.
  expect((await kick(bob, ada)).status()).toBe(403);
  expect((await role(bob, cem, 'admin')).status()).toBe(403);
  await bob.page.getByRole('button', { name: 'Channel settings' }).click();
  const channel = bob.page.getByRole('dialog', { name: 'Channel settings' });
  await channel.getByLabel('Name').fill(`talk-${id}`);
  await channel.getByRole('button', { name: 'Save' }).click();
  await expect(cem.page.getByRole('heading', { name: `talk-${id}` })).toBeVisible();

  // Admins can delete what others wrote, but not change it. Members can do neither.
  await say(cem.page, `rude ${id}`);
  await expect(message(bob.page, `rude ${id}`)).toBeVisible();
  await ada.context.request.post(`/api/channels/${text}/messages`, { data: { body: `kind ${id}` } });
  await openMenu(cem.page, `kind ${id}`);
  await expect(cem.page.locator('.menu-list').getByRole('button')).toHaveText(['Pin', 'Save for later', 'Remind me', 'Mark as unread', 'Forward', 'Copy link', `Block ${ada.name}`]);
  await cem.page.keyboard.press('Escape');
  await openMenu(bob.page, `rude ${id}`);
  await expect(bob.page.locator('.menu-list').getByRole('button')).toHaveText(['Pin', 'Save for later', 'Remind me', 'Mark as unread', 'Forward', 'Copy link', `Block ${cem.name}`, 'Delete']);
  await bob.page.keyboard.press('Escape');
  const { messages } = await (await cem.context.request.get(`/api/channels/${text}/messages`)).json();
  const [rude, kind] = messages.slice(-2).map((m: { id: string }) => `/api/messages/${m.id}`);
  expect((await cem.context.request.delete(kind)).status()).toBe(403);
  expect((await bob.context.request.patch(rude, { data: { body: 'x' } })).status()).toBe(403);
  await act(bob.page, `rude ${id}`, 'Delete');
  await expect(cem.page.getByText(`rude ${id}`)).toHaveCount(0);
  await expect(cem.page.getByText(`kind ${id}`)).toBeVisible();

  // Deleting a channel ends the call in it.
  await joinVoice(cem.page);
  await bob.page.getByRole('button', { name: 'Lounge', exact: true }).click();
  await expect(bob.page.locator('.people li')).toHaveCount(1);
  await bob.page.getByRole('button', { name: 'Channel settings' }).click();
  await channel.getByRole('button', { name: 'Delete channel' }).click();
  for (const { page } of [bob, cem]) {
    await expect(page.getByRole('button', { name: 'Lounge', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: `talk-${id}` })).toBeVisible();
    await expect(page.locator('.voice-status')).toHaveCount(0);
  }
  expect((await request.delete(`/api/channels/${text}`)).status()).toBe(400);
  const extra = await request.post('/api/channels', { data: { guild_id: guild, name: 'extra', kind: 'text' } });
  const extraId = (await extra.json()).id;
  const post = { data: { body: 'gone soon' } };
  const lost = await (await request.post(`/api/channels/${extraId}/messages`, post)).json();
  expect((await request.delete(`/api/channels/${extraId}`)).status()).toBe(204);
  expect((await request.get(`/api/channels/${extraId}/messages`)).status()).toBe(404);
  expect((await request.get(`/api/messages/${lost.id}/replies`)).status()).toBe(404);

  // Someone who is removed is out at once, also with the invite they made before.
  await bob.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await expect(bobs.getByRole('button', { name: `Manage ${ada.name}` })).toHaveCount(0);
  await bobs.getByRole('button', { name: `Manage ${cem.name}` }).click();
  await expect(bobs.getByRole('button', { name: 'Make admin' })).toHaveCount(0);
  await bobs.getByRole('button', { name: 'Remove from guild' }).click();
  await expect(bobs.locator('.members > li')).toHaveCount(2);
  await expect(cem.page.getByRole('alert')).toHaveText(`You are no longer in ${name}`);
  await expect(cem.page.getByRole('button', { name, exact: true })).toHaveCount(0);
  const join = (code: string) =>
    cem.context.request.post('/api/guilds/join', { data: { invite: code } });
  expect((await join(fromCem)).status()).toBe(403);

  // Open invites can be cancelled.
  const cancelled = await inviteTo(ada.context, guild);
  await bobs.getByRole('button', { name: 'Close' }).click();
  await bob.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await expect(bobs).toContainText('1 open invite');
  await bobs.getByRole('button', { name: 'Cancel open invites' }).click();
  await expect(bobs).not.toContainText('open invite');
  expect((await join(cancelled)).status()).toBe(403);

  // The owner has to hand the guild over before leaving, and can do so only once.
  expect((await ada.context.request.delete(`${base}/members/me`)).status()).toBe(400);
  await settings.getByRole('button', { name: 'Make owner' }).click();
  await expect(bobs.locator('.members > li').filter({ hasText: bob.name })).toContainText('Owner');
  expect((await role(ada, bob, 'admin')).status()).toBe(403);
  expect((await kick(ada, bob)).status()).toBe(403);
  expect((await ada.context.request.delete(`${base}/members/me`)).status()).toBe(204);

  // Coming back after having been an admin does not bring the role back.
  const again = await inviteTo(bob.context, guild);
  const back = await ada.context.request.post('/api/guilds/join', { data: { invite: again } });
  const { owner_id, admin_ids } = await back.json();
  expect(owner_id).toBe(ids[bob.name]);
  expect(admin_ids).not.toContain(ids[ada.name]);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

/** Makes a guild that all of these people are in, the first one as its owner, and opens it. */
async function guildOf(name: string, owner: Person, ...others: Person[]): Promise<string> {
  const guild = await createGuild(owner, name);
  for (const user of others) {
    const invite = await inviteTo(owner.context, guild);
    await user.context.request.post('/api/guilds/join', { data: { invite } });
    await user.page.getByRole('button', { name, exact: true }).click();
    await expect(user.page.getByRole('button', { name: `Guild: ${name}` })).toBeVisible();
  }
  return guild;
}

/** Opens the window of the open guild. */
async function openGuild(page: Page, name: string) {
  await page.getByRole('button', { name: `Guild: ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Guild' });
  await expect(dialog.locator('.members > li').first()).toBeVisible();
  return dialog;
}

/** The text channel that every new guild has. */
async function textIn(user: Person, guild: string): Promise<string> {
  const all = await (await user.context.request.get('/api/channels')).json();
  return all.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
}

test('people can be timed out and banned, and the log says by whom', async ({ browser }) => {
  const [ada, bob, cem, dan] = (await Promise.all(
    ['ada', 'bob', 'cem', 'dan'].map((n) => newUser(browser, n)),
  )) as [Person, Person, Person, Person];
  for (const { page } of [ada, bob, cem]) page.on('dialog', (d) => d.accept());
  const id = unique();
  const name = `Order ${id}`;
  const guild = await guildOf(name, ada, bob, cem, dan);
  const base = `/api/guilds/${guild}`;
  const text = await textIn(ada, guild);
  const [adaId, bobId, cemId, danId] = await Promise.all([ada, bob, cem, dan].map(idOf));
  const timeOut = (who: Person, whom: string, minutes = 5) =>
    who.context.request.put(`${base}/members/${whom}/timeout`, { data: { minutes } });
  const ban = (who: Person, whom: string) =>
    who.context.request.put(`${base}/bans/${whom}`, { data: {} });
  const { request } = cem.context;
  const first = await (
    await request.post(`/api/channels/${text}/messages`, { data: { body: `noise ${id}` } })
  ).json();

  // Ordinary members can do none of this, moderators only to ordinary members.
  for (const attempt of [timeOut(bob, cemId!), ban(bob, cemId!), bob.context.request.get(`${base}/bans`)]) {
    expect((await attempt).status()).toBe(403);
  }
  const made = await ada.context.request.post(`${base}/groups`, {
    data: { name: 'Mods', permissions: ['time_out', 'ban_people'] },
  });
  const mods = (await made.json()).id;
  for (const person of [bobId, danId]) {
    await ada.context.request.put(`${base}/groups/${mods}/members/${person}`);
  }
  for (const attempt of [timeOut(bob, adaId!), ban(bob, adaId!), timeOut(bob, danId!), ban(bob, danId!)]) {
    expect((await attempt).status()).toBe(403);
  }
  expect((await timeOut(bob, bobId!)).status()).toBe(400);
  expect((await timeOut(bob, cemId!, 0)).status()).toBe(400);
  expect((await timeOut(bob, cemId!, 60 * 24 * 29)).status()).toBe(400);
  expect((await bob.context.request.get(`${base}/log`)).status()).toBe(403);

  // A timeout leaves only reading, and ends the call.
  await joinVoice(cem.page);
  const members = await openGuild(bob.page, name);
  await expect(members.getByRole('button', { name: `Manage ${dan.name}` })).toHaveCount(0);
  await members.getByRole('button', { name: `Manage ${cem.name}` }).click();
  await expect(members.getByRole('button', { name: 'Remove from guild' })).toHaveCount(0);
  await members.getByLabel('Reason').fill(`too loud ${id}`);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/manage-member.png` });
  await members.getByLabel(`Time ${cem.name} out`).selectOption('1 hour');
  await expect(members.locator('.members > li').filter({ hasText: cem.name })).toContainText('Timed out until');
  await expect(cem.page.getByRole('alert')).toHaveText('You left the call because you are timed out');
  await expect(cem.page.locator('.voice-status')).toHaveCount(0);
  await expect(cem.page.getByText('You are timed out in this guild until')).toBeVisible();
  await cem.page.getByRole('button', { name: 'general', exact: true }).click();
  await expect(cem.page.getByText(`noise ${id}`)).toBeVisible();
  await expect(cem.page.getByRole('textbox', { name: /^Message #/ })).toHaveCount(0);
  await expect(cem.page.getByText('You are timed out in this guild until')).toBeVisible();
  if (process.env.SHOTS) await cem.page.screenshot({ path: `${process.env.SHOTS}/timed-out.png` });
  const post = () => request.post(`/api/channels/${text}/messages`, { data: { body: `still here ${id}` } });
  for (const attempt of [
    post(),
    request.patch(`/api/messages/${first.id}`, { data: { body: 'x' } }),
    request.put(`/api/messages/${first.id}/reactions/${encodeURIComponent('👍')}`),
    request.put(`/api/messages/${first.id}/pin`),
    request.put(`${base}/members/me/nickname`, { data: { name: 'x' } }),
  ]) {
    const answer = await attempt;
    expect(answer.status()).toBe(403);
    expect((await answer.json()).error).toBe('You are timed out in this guild');
  }
  // Only here, and not by leaving and coming back.
  const elsewhere = await textIn(cem, await firstGuild(cem.context));
  expect(
    (await request.post(`/api/channels/${elsewhere}/messages`, { data: { body: 'fine' } })).status(),
  ).toBe(201);
  await request.delete(`${base}/members/me`);
  const back = await inviteTo(ada.context, guild);
  await request.post('/api/guilds/join', { data: { invite: back } });
  expect((await post()).status()).toBe(403);
  await cem.page.getByRole('button', { name, exact: true }).click();
  await members.getByRole('button', { name: 'End timeout' }).click();
  await expect(cem.page.getByRole('textbox', { name: /^Message #/ })).toBeVisible();
  expect((await post()).status()).toBe(201);

  // Someone who is banned is out, and an invite does not help.
  await members.getByLabel('Reason').fill(`spam ${id}`);
  await members.getByRole('button', { name: 'Ban', exact: true }).click();
  await expect(cem.page.getByRole('alert')).toHaveText(`You are no longer in ${name}`);
  await expect(members.locator('.members > li')).toHaveCount(3);
  const code = await inviteTo(ada.context, guild);
  const join = () => request.post('/api/guilds/join', { data: { invite: code } });
  const refused = await join();
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toBe('You are banned from this guild');
  expect(JSON.stringify(await (await dan.context.request.get('/api/guilds')).json())).not.toContain('spam');
  await members.getByRole('button', { name: 'Banned people' }).click();
  await expect(members.locator('.devices li')).toContainText(`spam ${id}`);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/bans.png` });
  await members.getByRole('button', { name: `Lift the ban of ${cem.name}` }).click();
  await expect(members.getByText('Nobody is banned.')).toBeVisible();
  // The invite was not used up.
  expect((await join()).status()).toBe(200);

  await expect(members.getByRole('button', { name: 'Log', exact: true })).toHaveCount(0);
  const owners = await openGuild(ada.page, name);
  await owners.getByRole('button', { name: 'Log', exact: true }).click();
  const log = owners.locator('.log li');
  await expect(log.first()).toContainText(`${bob.name} lifted the ban of ${cem.name}`);
  await expect(log.nth(1)).toContainText(`${bob.name} banned ${cem.name}`);
  await expect(log.nth(1)).toContainText(`spam ${id}`);
  await expect(log.nth(3)).toContainText(`${bob.name} timed ${cem.name} out for 1 hour`);
  await expect(log.last()).toContainText(`${ada.name} added the group Mods`);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/log.png` });
  expect([...ada.errors, ...bob.errors, ...cem.errors, ...dan.errors]).toEqual([]);
});

test('the log hides channels from admins who do not see them', async ({ browser }) => {
  const [ada, bob, cem] = (await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)))) as [Person, Person, Person];
  const id = unique();
  const guild = await guildOf(`Quiet ${id}`, ada, bob, cem);
  const base = `/api/guilds/${guild}`;
  const [bobId, cemId, adaId] = await Promise.all([bob, cem, ada].map(idOf));
  const { request } = ada.context;
  await request.put(`${base}/members/${bobId}/role`, { data: { role: 'admin' } });
  const group = (await (await request.post(`${base}/groups`, { data: { name: 'Few' } })).json()).id;
  for (const person of [adaId, cemId]) await request.put(`${base}/groups/${group}/members/${person}`);
  const made = await request.post('/api/channels', { data: { guild_id: guild, name: 'temp', kind: 'text' } });
  const channel = `/api/channels/${(await made.json()).id}`;
  const view = [{ permission: 'view', everyone: false, group_ids: [group], admins: false }];
  expect((await request.put(`${channel}/rules`, { data: view })).status()).toBe(204);
  await request.patch(channel, { data: { name: `party-${id}`, slow_seconds: 30 } });
  const post = await cem.context.request.post(`${channel}/messages`, { data: { body: 'hi' } });
  await request.delete(`/api/messages/${(await post.json()).id}`);
  await request.delete(channel);
  const log = async (who: Person) =>
    (await (await who.context.request.get(`${base}/log`)).json()).entries.map((e: any) => e.what);
  expect((await log(ada)).slice(0, 5)).toEqual([
    `deleted the channel party-${id}`,
    `deleted a message by ${cem.name} in party-${id}`,
    `set slow mode in party-${id} to 30 seconds`,
    `renamed the channel temp to party-${id}`,
    'changed the permissions of temp',
  ]);
  expect((await log(bob))[0]).toBe('added the channel temp');
  expect((await log(bob)).join()).not.toContain('party');
});

test('slow mode makes people wait between messages', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const id = unique();
  const guild = await guildOf(`Slow ${id}`, ada, bob);
  const text = await textIn(ada, guild);
  await ada.page.getByRole('button', { name: 'Channel settings' }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Channel settings' });
  await settings.getByLabel('Slow mode').selectOption('One message every 10 seconds');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/slow-settings.png` });
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toBeHidden();
  await expect(bob.page.getByText('Slow mode: one message every 10 seconds.')).toBeVisible();
  await expect(ada.page.getByText('Slow mode: one')).toHaveCount(0);

  await say(bob.page, `one ${id}`);
  await expect(message(bob.page, `one ${id}`)).toBeVisible();
  await expect(bob.page.getByText(/You can write again in \d+ s/)).toBeVisible();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/slow.png` });
  // What could not be sent is still there.
  await say(bob.page, `two ${id}`);
  await expect(bob.page.getByRole('alert')).toContainText('Slow mode is on here');
  await expect(bob.page.getByRole('textbox', { name: /^Message #/ })).toHaveValue(`two ${id}`);
  await bob.page.reload();
  await expect(bob.page.getByText(/You can write again in \d+ s/)).toBeVisible();
  // A scheduled message waits for its turn.
  const later = { data: { body: `later ${id}`, send_at: Date.now() } };
  expect((await bob.context.request.post(`/api/channels/${text}/scheduled`, later)).status()).toBe(204);
  // Editing does not count, and neither does it hold for the owner.
  await act(bob.page, `one ${id}`, 'Edit');
  await bob.page.getByRole('textbox', { name: 'Edit message' }).fill(`first ${id}`);
  await bob.page.getByRole('textbox', { name: 'Edit message' }).press('Enter');
  await expect(message(ada.page, `first ${id}`)).toBeVisible();
  for (const n of [1, 2]) await say(ada.page, `owner ${n} ${id}`);
  await expect(message(bob.page, `owner 2 ${id}`)).toBeVisible();
  await expect(message(ada.page, `later ${id}`)).toBeVisible();

  // Two at the same moment do not both get through, and a mistake costs nothing.
  const post = (data: object) => bob.context.request.post(`/api/channels/${text}/messages`, { data });
  await expect(bob.page.getByText(/You can write again/)).toHaveCount(0);
  expect((await post({ body: 'x', files: ['65a000000000000000000001'] })).status()).toBe(404);
  const both = await Promise.all([post({ body: `a ${id}` }), post({ body: `b ${id}` })]);
  expect(both.map((r) => r.status()).sort()).toEqual([201, 429]);
  expect((await bob.context.request.patch(`/api/channels/${text}`, { data: { slow_seconds: 0 } })).status()).toBe(403);
  await ada.context.request.patch(`/api/channels/${text}`, { data: { slow_seconds: 0 } });
  expect((await post({ body: `c ${id}` })).status()).toBe(201);
  expect(ada.errors).toEqual([]);
});

test('blocking someone keeps them away', async ({ browser }) => {
  const [ada, bob, cem] = (await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)))) as [Person, Person, Person];
  ada.page.on('dialog', (d) => d.accept());
  const id = unique();
  const guild = await guildOf(`Calm ${id}`, ada, bob, cem);
  const text = await textIn(ada, guild);
  const [adaId, bobId] = await Promise.all([ada, bob].map(idOf));
  const chat = await (await bob.context.request.post('/api/chats', { data: { people: [adaId] } })).json();
  const write = (who: Person, channel: string, body: string) =>
    who.context.request.post(`/api/channels/${channel}/messages`, { data: { body } });
  const before = await (await write(bob, chat.id, `psst ${id}`)).json();
  await write(bob, text, `annoying ${id}`);

  // Blocking ends a call between the two.
  await openChat(ada.page, bob.name);
  await ada.page.getByRole('button', { name: 'Call', exact: true }).click();
  await bob.page.getByRole('button', { name: 'Answer' }).click();
  await expect(ada.page.locator('.people li')).toHaveCount(2);
  await ada.page.getByRole('button', { name: `Calm ${id}`, exact: true }).click();
  await act(ada.page, `annoying ${id}`, `Block ${bob.name}`);
  await expect(ada.page.getByText(`annoying ${id}`)).toHaveCount(0);
  await expect(ada.page.getByRole('button', { name: 'Direct messages' })).toHaveText('');
  await expect(ada.page.getByText('Message by someone you blocked')).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/blocked.png` });
  await ada.page.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(ada.page.getByText(`annoying ${id}`)).toBeVisible();

  // Neither can write to the other alone, or drag them into a group chat.
  for (const [who, whom] of [[ada, bobId], [bob, adaId]] as const) {
    expect((await write(who, chat.id, 'x')).status()).toBe(403);
    const people = [whom, await idOf(cem)];
    expect((await who.context.request.post('/api/chats', { data: { people } })).status()).toBe(403);
  }
  const edit = { data: { body: 'x' } };
  expect((await bob.context.request.patch(`/api/messages/${before.id}`, edit)).status()).toBe(403);
  const react = `/api/messages/${before.id}/reactions/${encodeURIComponent('👍')}`;
  expect((await bob.context.request.put(react)).status()).toBe(403);

  // They cannot call each other either. In a group they can, but it does not ring for ada.
  await expect(ada.page.locator('.voice-status')).toHaveCount(0);
  await cem.context.request.post('/api/chats', { data: { people: [adaId, bobId] } });
  await bob.page.getByRole('button', { name: 'Direct messages' }).click();
  const chats = bob.page.locator('.channel').filter({ hasText: ada.name });
  await chats.filter({ hasNotText: cem.name }).click();
  await bob.page.getByRole('button', { name: 'Leave voice' }).first().click();
  await bob.page.getByRole('button', { name: 'Call', exact: true }).click();
  await expect(bob.page.getByRole('alert')).toHaveText('You cannot write to this person');
  await chats.filter({ hasText: cem.name }).click();
  await bob.page.getByRole('button', { name: 'Call', exact: true }).click();
  await expect(cem.page.getByRole('alertdialog')).toContainText(bob.name);
  await expect(ada.page.getByRole('alertdialog')).toHaveCount(0);
  await cem.page.getByRole('button', { name: 'Answer' }).click();
  for (const { page } of [bob, cem]) await page.getByRole('button', { name: 'Leave voice' }).first().click();

  // What bob writes elsewhere is no news, also after a reload. What others write is.
  const mine = async () =>
    (await (await ada.context.request.get('/api/channels')).json()).find((c: any) => c.id === text);
  await ada.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await write(bob, text, `@${ada.name} hey ${id}`);
  await ada.page.waitForTimeout(1000);
  const calm = ada.page.getByRole('button', { name: `Calm ${id}`, exact: true });
  await expect(calm).not.toHaveClass(/unread/);
  expect(await mine()).toMatchObject({ unread: false, pings: 0 });
  await ada.page.reload();
  await expect(calm).toBeVisible();
  await expect(calm).not.toHaveClass(/unread/);
  await write(cem, text, `@${ada.name} hello ${id}`);
  await expect(calm).toHaveClass(/unread/);
  expect(await mine()).toMatchObject({ unread: true, pings: 1 });

  // The list in the account window undoes it.
  await ada.page.getByRole('button', { name: 'Direct messages' }).click();
  await ada.page.locator('.channel').filter({ hasText: bob.name, hasNotText: cem.name }).click();
  await expect(ada.page.getByText(`You have blocked ${bob.name}.`)).toBeVisible();
  await expect(ada.page.getByRole('button', { name: `Unblock ${bob.name}` })).toBeVisible();
  const account = await openAccount(ada.page, ada.name, 'Blocked people');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/blocked-people.png` });
  await account.getByRole('button', { name: `Unblock ${bob.name}` }).click();
  await expect(account.getByText('You have not blocked anyone.')).toBeVisible();
  await account.getByRole('button', { name: 'Close' }).click();
  await expect(ada.page.getByRole('textbox', { name: `Message ${bob.name}` })).toBeVisible();
  await expect(ada.page.getByText(`psst ${id}`)).toBeVisible();
  expect((await write(bob, chat.id, `again ${id}`)).status()).toBe(201);
  // Someone unknown cannot be blocked, which would tell that they exist.
  expect((await ada.context.request.put('/api/blocks/65a000000000000000000001')).status()).toBe(404);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('people can have another name in each guild', async ({ browser }) => {
  const [ada, bob, cem] = (await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)))) as [Person, Person, Person];
  const id = unique();
  const name = `Stage ${id}`;
  const guild = await guildOf(name, ada, bob, cem);
  await say(bob.page, `break a leg ${id}`);
  const bobs = await openGuild(bob.page, name);
  await bobs.getByRole('button', { name: 'Your nickname here' }).click();
  const field = bobs.getByLabel(`Nickname of ${bob.name}`);
  // Nobody can pass for someone else.
  for (const taken of [ada.name.toUpperCase(), 'everyone']) {
    await field.fill(taken);
    await bobs.getByRole('button', { name: 'Save nickname' }).click();
    await expect(bobs.getByRole('alert')).toHaveText('Someone else here has that name');
  }
  await field.fill(`Sir Bob ${id}`);
  await bobs.getByRole('button', { name: 'Save nickname' }).click();
  await expect(message(ada.page, `break a leg ${id}`).locator('strong')).toHaveText(`Sir Bob ${id}`);
  await bobs.getByRole('button', { name: 'Close' }).click();

  // Suggestions find it, and mentions show it.
  const box = ada.page.getByRole('textbox', { name: /^Message #/ });
  await box.pressSequentially('hi @sir');
  await expect(ada.page.getByRole('option')).toContainText(`Sir Bob ${id}`);
  await box.press('Enter');
  await box.press('Enter');
  await expect(bob.page.locator('.mention.own')).toHaveText(`@Sir Bob ${id}`);
  await joinVoice(bob.page);
  await expect(ada.page.locator('.occupants')).toContainText(`Sir Bob ${id}`);
  await expect(ada.page.locator('.occupants')).not.toContainText(bob.name);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/nickname.png` });

  // Only here.
  await ada.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await bob.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await say(bob.page, `plain ${id}`);
  await expect(message(ada.page, `plain ${id}`).locator('strong')).toHaveText(bob.name);

  // The owner and admins can change those of others, members cannot.
  const url = async (of: Person) => `/api/guilds/${guild}/members/${await idOf(of)}/nickname`;
  const to = (nickname: string) => ({ data: { name: nickname } });
  expect((await cem.context.request.put(await url(bob), to('x'))).status()).toBe(403);
  expect((await cem.context.request.put(await url(cem), to(`sir bob ${id}`))).status()).toBe(409);
  expect((await cem.context.request.put(await url(cem), to('a\u202eb'))).status()).toBe(400);
  expect((await ada.context.request.put(await url(bob), to(''))).status()).toBe(204);
  await bob.page.getByRole('button', { name, exact: true }).click();
  await bob.page.getByRole('button', { name: 'general', exact: true }).click();
  await expect(message(bob.page, `break a leg ${id}`).locator('strong')).toHaveText(bob.name);
  expect([...ada.errors, ...cem.errors]).toEqual([]);
});

test('guilds and accounts can be deleted for good', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  for (const { page } of [ada, bob]) page.on('dialog', (d) => d.accept());
  const id = unique();
  const name = `Short ${id}`;
  const guild = await guildOf(name, ada, bob);
  const text = await textIn(ada, guild);
  const open = await inviteTo(ada.context, guild);
  await say(ada.page, `last words ${id}`);
  await joinVoice(bob.page);
  const url = `/api/guilds/${guild}/delete`;
  const confirmation = { data: { password: PASSWORD } };
  expect((await bob.context.request.post(url, confirmation)).status()).toBe(403);

  const settings = await openGuild(ada.page, name);
  await settings.getByRole('button', { name: 'Delete guild' }).click();
  await settings.getByLabel('Current password').fill('not my password');
  const confirm = settings.locator('form').getByRole('button', { name: 'Delete guild' });
  await confirm.click();
  await expect(settings.getByRole('alert')).toHaveText('The current password is wrong');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/delete-guild.png` });
  await settings.getByLabel('Current password').fill(PASSWORD);
  await confirm.click();
  for (const { page } of [ada, bob]) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
    await expect(page.locator('.voice-status')).toHaveCount(0);
  }
  expect((await ada.context.request.get(`/api/channels/${text}/messages`)).status()).toBe(404);
  const join = { data: { invite: open } };
  expect((await bob.context.request.post('/api/guilds/join', join)).status()).toBe(403);

  // The account: messages stay, without the name.
  await say(bob.page, `from bob ${id}`);
  const chat = await (await bob.context.request.post('/api/chats', { data: { people: [await idOf(ada)] } })).json();
  await bob.context.request.post(`/api/channels/${chat.id}/messages`, { data: { body: `bye ${id}` } });
  const own = await bob.context.request.post('/api/guilds', { data: { name: `Alone ${id}` } });
  const alone = (await own.json()).id;
  const invite = await inviteTo(bob.context, alone);
  await ada.context.request.post('/api/guilds/join', { data: { invite } });
  const account = await openAccount(bob.page, bob.name, 'Delete account');
  await account.getByLabel('Current password').fill(PASSWORD);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/delete-account.png` });
  await account.getByRole('button', { name: 'Delete my account' }).click();
  await expect(account.getByRole('alert')).toContainText('You own a guild with other people in it');
  await ada.context.request.delete(`/api/guilds/${alone}/members/me`);
  await account.getByLabel('Current password').fill(PASSWORD);
  await account.getByRole('button', { name: 'Delete my account' }).click();
  await expect(bob.page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  const login = { data: { name: bob.name, password: PASSWORD } };
  expect((await bob.context.request.post('/api/login', login)).status()).toBe(401);
  expect((await bob.context.request.get('/api/me')).status()).toBe(401);

  await ada.page.reload();
  await expect(message(ada.page, `from bob ${id}`).locator('strong')).toHaveText('Deleted user');
  await ada.page.getByRole('button', { name: 'Direct messages' }).click();
  await ada.page.getByRole('button', { name: 'Deleted user' }).first().click();
  await expect(message(ada.page, `bye ${id}`)).toContainText('Deleted user');
  const late = { data: { body: 'x' } };
  expect((await ada.context.request.post(`/api/channels/${chat.id}/messages`, late)).status()).toBe(403);
  // The name is free again.
  const again = await browser.newContext();
  contexts.push(again);
  const account2 = { name: bob.name, password: PASSWORD, invite: await newInvite(browser) };
  expect((await again.request.post('/api/register', { data: account2 })).status()).toBe(201);
});

const idOf = async (user: { context: BrowserContext }): Promise<string> =>
  (await (await user.context.request.get('/api/me')).json()).id;

/** Starts a conversation from the list of direct messages. */
async function openChat(page: Page, ...names: string[]) {
  await page.getByRole('button', { name: 'Direct messages' }).click();
  await page.getByRole('button', { name: 'New message' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New message' });
  for (const name of names) {
    await dialog.getByLabel('Find people').fill(name);
    await dialog.getByLabel(name).check();
  }
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/new-chat.png` });
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(dialog).toBeHidden();
}

test('two people can write to each other in private', async ({ browser }) => {
  const [ada, bob, eve] = await Promise.all([
    newUser(browser, 'ada'),
    newUser(browser, 'bob'),
    newUser(browser, 'eve'),
  ]);
  const id = unique();
  const told: string[] = [];
  eve.page.on('websocket', (ws) => ws.on('framereceived', (f) => told.push(String(f.payload))));
  await eve.page.reload();
  await expect(eve.page.getByRole('button', { name: 'general' })).toBeVisible();

  await openChat(ada.page, bob.name);
  await expect(ada.page.getByRole('heading', { name: bob.name })).toBeVisible();
  // Bob hears of it only once something has been said.
  const direct = bob.page.getByRole('button', { name: 'Direct messages' });
  await expect(direct).not.toHaveClass(/unread/);
  await say(ada.page, `psst ${id}`);
  await expect(direct).toHaveClass(/unread/);

  // Being unread survives opening the app again, and so does having read it.
  await bob.page.reload();
  await expect(direct).toHaveClass(/unread/);
  await direct.click();
  await expect(message(bob.page, `psst ${id}`)).toContainText(ada.name);
  await expect(direct).not.toHaveClass(/unread/);
  await expect
    .poll(async () => {
      const list = await (await bob.context.request.get('/api/channels')).json();
      return list.find((c: any) => c.kind === 'direct').unread;
    })
    .toBe(false);
  await reply(bob.page, `psst ${id}`, `what ${id}`);
  await message(ada.page, `psst ${id}`).getByRole('button', { name: '1 reply' }).click();
  await expect(ada.page.getByText(`what ${id}`)).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/direct.png` });

  // Both get the same conversation, whoever opens it.
  const open = async (who: typeof ada, ...people: string[]) =>
    who.context.request.post('/api/chats', { data: { people } });
  const chat = await (await open(bob, await idOf(ada))).json();
  expect((await (await open(ada, await idOf(bob))).json()).id).toBe(chat.id);

  // Nobody else can see it or get into it.
  const { request } = eve.context;
  const history = await (await ada.context.request.get(`/api/channels/${chat.id}/messages`)).json();
  const first = history.messages[0].id;
  for (const attempt of [
    request.get(`/api/channels/${chat.id}/messages`),
    request.post(`/api/channels/${chat.id}/messages`, { data: { body: 'x' } }),
    request.get(`/api/messages/${first}/replies`),
    request.patch(`/api/channels/${chat.id}`, { data: { name: 'x' } }),
    request.put(`/api/channels/${chat.id}/read`, { data: { message_id: chat.id } }),
    request.post(`/api/channels/${chat.id}/members`, { data: { people: [await idOf(ada)] } }),
  ]) {
    expect((await attempt).status()).toBe(404);
  }
  expect(told.join()).toContain('hello');
  expect(told.join()).not.toContain(id);
  expect((await ada.context.request.delete(`/api/channels/${chat.id}`)).status()).toBe(400);

  // Without a guild in common, they can read what was said but not go on.
  const guild = await firstGuild(bob.context);
  expect((await bob.context.request.delete(`/api/guilds/${guild}/members/me`)).status()).toBe(204);
  const late = { data: { body: 'too late' } };
  expect((await ada.context.request.post(`/api/channels/${chat.id}/messages`, late)).status()).toBe(403);
  expect((await ada.context.request.get(`/api/channels/${chat.id}/messages`)).status()).toBe(200);
  expect((await open(ada, await idOf(bob))).status()).toBe(404);
  expect([...ada.errors, ...bob.errors, ...eve.errors]).toEqual([]);
});

test('a conversation can be closed, and comes back with the next message', async ({ browser }) => {
  const [ada, bob, cem] = (await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)))) as [Person, Person, Person];
  const id = unique();
  const listed = (page: Page, name: string) => page.locator('.conversation').filter({ hasText: name });
  const title = (page: Page, name: string) => page.getByRole('main').getByRole('heading', { name, exact: true });
  const close = async (page: Page, name: string) => {
    await listed(page, name).hover();
    await listed(page, name).getByRole('button', { name: `Close ${name}` }).click();
  };
  await openChat(ada.page, cem.name);
  await say(ada.page, `hi ${id}`);
  await openChat(ada.page, bob.name);
  await say(ada.page, `psst ${id}`);
  await expect(message(ada.page, `psst ${id}`)).toBeVisible();
  await bob.page.getByRole('button', { name: 'Direct messages' }).click();
  await expect(message(bob.page, `psst ${id}`)).toBeVisible();

  // It is gone on all devices, and another one opens in its place. Bob still has it.
  const second = await ada.context.newPage();
  await second.goto('/');
  await expect(title(second, bob.name)).toBeVisible();
  await listed(ada.page, bob.name).hover();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/close.png` });
  await close(ada.page, bob.name);
  for (const page of [ada.page, second]) {
    await expect(listed(page, bob.name)).toHaveCount(0);
    await expect(title(page, cem.name)).toBeVisible();
  }
  await second.close();
  await ada.page.reload();
  await expect(title(ada.page, cem.name)).toBeVisible();
  await expect(listed(ada.page, bob.name)).toHaveCount(0);
  await expect(listed(bob.page, ada.name)).toHaveCount(1);

  // A new message brings it back, as unread.
  await say(bob.page, `back ${id}`);
  await expect(listed(ada.page, bob.name).locator('.channel')).toHaveClass(/unread/);
  // Closing counts as reading, also without opening it.
  await close(ada.page, bob.name);
  await expect(listed(ada.page, bob.name)).toHaveCount(0);
  const chat = async () =>
    (await (await ada.context.request.get('/api/channels')).json()).find(
      (c: any) => c.kind === 'direct' && c.members.some((m: any) => m.name === bob.name),
    );
  await expect.poll(chat).toMatchObject({ closed: true, unread: false });

  // So does opening it again, with everything still there.
  await openChat(ada.page, bob.name);
  await expect(message(ada.page, `psst ${id}`)).toBeVisible();
  await expect(listed(ada.page, bob.name)).toHaveCount(1);
  await expect.poll(chat).toMatchObject({ closed: false });

  // Whoever closes it without having seen the newest message keeps it.
  const { id: channel, last_message } = await chat();
  const closing = (who: Person, where: string, message_id: string) =>
    who.context.request.put(`/api/channels/${where}/closed`, { data: { message_id } });
  await say(bob.page, `quick ${id}`);
  await expect(message(ada.page, `quick ${id}`)).toBeVisible();
  expect((await closing(ada, channel, last_message)).status()).toBe(204);
  expect(await chat()).toMatchObject({ closed: false });
  await expect(listed(ada.page, bob.name)).toHaveCount(1);
  // Nobody can do it for others, or with a channel of a guild.
  expect((await closing(cem, channel, last_message)).status()).toBe(404);
  const text = await textIn(ada, await firstGuild(ada.context));
  expect((await closing(ada, text, last_message)).status()).toBe(400);

  // The last one, and one without messages.
  await close(ada.page, bob.name);
  await close(ada.page, cem.name);
  await expect(ada.page.getByText('Write to someone from your guilds')).toBeVisible();
  await openChat(cem.page, bob.name);
  await close(cem.page, bob.name);
  await expect(listed(cem.page, bob.name)).toHaveCount(0);
  await cem.page.reload();
  await cem.page.getByRole('button', { name: 'Direct messages' }).click();
  await expect(listed(cem.page, ada.name)).toHaveCount(1);
  await expect(listed(cem.page, bob.name)).toHaveCount(0);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('on a phone, a conversation is closed from its menu', async ({ browser }) => {
  const bob = await newUser(browser, 'bob');
  const { page, context } = await newUserOnPhone(browser);
  const id = unique();
  const made = await context.request.post('/api/chats', { data: { people: [await idOf(bob)] } });
  const chat = (await made.json()).id;
  await context.request.post(`/api/channels/${chat}/messages`, { data: { body: `psst ${id}` } });
  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();
  await page.getByRole('button', { name: 'Direct messages' }).tap();
  const row = page.locator('.conversation').filter({ hasText: bob.name });
  await row.tap();
  await expect(page.getByText(`psst ${id}`)).toBeVisible();
  await page.getByRole('button', { name: 'More about this channel' }).tap();
  await page.waitForTimeout(400);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/close-phone.png` });
  await page.getByRole('button', { name: 'Close conversation' }).tap();
  await expect(page.getByRole('navigation', { name: 'Channels' }).getByText('Write to someone from your guilds')).toBeVisible();
  await expect(row).toHaveCount(0);
  // Typing the name finds it again.
  await page.getByRole('button', { name: 'Jump to…' }).tap();
  await page.getByRole('combobox').fill(bob.name);
  await page.getByRole('option', { name: bob.name }).tap();
  await expect(page.getByText(`psst ${id}`)).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();
  await expect(row).toHaveCount(1);
});

test('a group chat can be named, joined by others and left', async ({ browser }) => {
  const [ada, bob, cem, dan] = (await Promise.all(
    ['ada', 'bob', 'cem', 'dan'].map((n) => newUser(browser, n)),
  )) as [Person, Person, Person, Person];
  const id = unique();
  for (const { page } of [ada, bob, cem, dan]) page.on('dialog', (d) => d.accept());
  await openChat(ada.page, bob.name, cem.name);
  await expect(ada.page.getByRole('heading', { name: `${bob.name}, ${cem.name}` })).toBeVisible();
  await say(ada.page, `lunch ${id}`);
  for (const { page } of [bob, cem]) {
    await page.getByRole('button', { name: 'Direct messages' }).click();
    await expect(page.getByText(`lunch ${id}`)).toBeVisible();
  }

  await bob.page.getByRole('button', { name: 'Group settings' }).click();
  const settings = bob.page.getByRole('dialog', { name: 'Group settings' });
  await settings.getByLabel('Name').fill(`Food ${id}`);
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(ada.page.getByRole('heading', { name: `Food ${id}` })).toBeVisible();
  await bob.page.getByRole('button', { name: 'Group settings' }).click();
  await settings.getByRole('button', { name: 'Add people' }).click();
  const add = bob.page.getByRole('dialog', { name: 'Add people' });
  await expect(add.getByLabel(cem.name)).toHaveCount(0);
  await add.getByLabel(dan.name).check();
  await add.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(settings.getByRole('listitem')).toHaveCount(4);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/group.png` });
  await dan.page.getByRole('button', { name: 'Direct messages' }).click();
  await expect(dan.page.getByText(`lunch ${id}`)).toBeVisible();

  await settings.getByRole('button', { name: 'Leave' }).click();
  await expect(bob.page.getByText('Write to someone from your guilds')).toBeVisible();
  await say(ada.page, `without bob ${id}`);
  await expect(dan.page.getByText(`without bob ${id}`)).toBeVisible();
  const [chat] = (await (await ada.context.request.get('/api/channels')).json()).filter(
    (c: any) => c.kind === 'group',
  );
  expect(chat.members.map((m: any) => m.name).sort()).toEqual([ada.name, cem.name, dan.name].sort());
  expect((await bob.context.request.get(`/api/channels/${chat.id}/messages`)).status()).toBe(404);
  expect([...ada.errors, ...bob.errors, ...cem.errors, ...dan.errors]).toEqual([]);
});

/** Creates a guild with some people in it, and opens it for all of them. */
async function newCrew(browser: Browser, ...names: string[]) {
  const people = await Promise.all(names.map((n) => newUser(browser, n)));
  const name = `Crew ${unique()}`;
  const guild = await createGuild(people[0]!, name);
  for (const person of people) {
    person.page.on('dialog', (d) => d.accept());
    if (person === people[0]) continue;
    const invite = await inviteTo(people[0]!.context, guild);
    await person.context.request.post('/api/guilds/join', { data: { invite } });
    await person.page.getByRole('button', { name, exact: true }).click();
    await expect(person.page.getByRole('button', { name: `Guild: ${name}` })).toBeVisible();
  }
  return { people, guild, name };
}

test('a channel can be for some groups only, and others do not know of it', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob', 'eve');
  const [ada, bob, eve] = people as [Person, Person, Person];
  const id = unique();
  const owner = ada.context.request;
  const { request } = eve.context;
  const [adaId, bobId, eveId] = [await idOf(ada), await idOf(bob), await idOf(eve)];
  const groups = `/api/guilds/${guild}/groups`;
  const crew = (await (await owner.post(groups, { data: { name: 'Planners' } })).json()).id;
  const create = async (kind: string) =>
    (await (await owner.post('/api/channels', { data: { guild_id: guild, name: `new-${kind}`, kind } })).json()).id;
  const [text, voice] = [await create('text'), await create('voice')];
  const told: string[] = [];
  eve.page.on('websocket', (ws) => ws.on('framereceived', (f) => told.push(String(f.payload))));
  await eve.page.reload();
  await expect(eve.page.getByRole('button', { name: 'new-text' })).toBeVisible();

  // Ada hides both, and they are gone for the others at once.
  const settings = ada.page.getByRole('dialog', { name: 'Channel settings' });
  const sees = settings.getByRole('combobox', { name: 'Who sees this channel' });
  const hide = async (old: string, name: string) => {
    await ada.page.getByRole('button', { name: old }).click();
    await ada.page.getByRole('button', { name: 'Channel settings' }).click();
    await sees.selectOption('Only some groups');
    await expect(settings.getByRole('heading', { name: 'People who see this (1)' })).toBeVisible();
    await expect(eve.page.getByRole('button', { name: old })).toHaveCount(0);
    await expect(bob.page.getByRole('button', { name: old })).toHaveCount(0);
    await settings.getByLabel('Planners').check();
    told.length = 0;
    await settings.getByRole('textbox', { name: 'Name' }).fill(name);
    await settings.getByRole('button', { name: 'Save' }).click();
    await expect(settings).toBeHidden();
  };
  const [plans, den] = [`plans-${id}`, `den-${id}`];
  await hide('new-text', plans);
  await hide('new-voice', den);
  await ada.page.getByRole('button', { name: plans }).click();
  await say(ada.page, `party ${id}`);
  await joinVoice(ada.page, den);

  // Whoever comes into the group sees them, with what was written before and who is in the call.
  await expect(bob.page.getByRole('button', { name: plans })).toHaveCount(0);
  expect((await owner.put(`${groups}/${crew}/members/${bobId}`)).status()).toBe(204);
  await bob.page.getByRole('button', { name: plans }).click();
  await expect(bob.page.getByText(`party ${id}`)).toBeVisible();
  await expect(bob.page.locator('.occupants li')).toHaveText([new RegExp(ada.name)]);
  await joinVoice(bob.page, den);
  await expect(ada.page.locator('.people li')).toHaveCount(2);
  await expectNewSound(ada.page, 1);
  await ada.page.getByRole('button', { name: plans }).click();
  await ada.page.getByRole('button', { name: 'Channel settings' }).click();
  await expect(settings.getByRole('heading', { name: 'People who see this (2)' })).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/who-sees.png` });

  const { messages } = await (await owner.get(`/api/channels/${text}/messages`)).json();
  const expectHidden = async (who: Person, secret = id) => {
    const asThem = who.context.request;
    for (const attempt of [
      asThem.get(`/api/channels/${text}/messages`),
      asThem.get(`/api/channels/${text}/pins`),
      asThem.post(`/api/channels/${text}/messages`, { data: { body: 'x' } }),
      asThem.get(`/api/messages/${messages[0].id}/replies`),
      asThem.put(`/api/messages/${messages[0].id}/pin`),
      asThem.patch(`/api/channels/${text}`, { data: { topic: 'x' } }),
      asThem.put(`/api/channels/${text}/rules`, { data: [] }),
      asThem.delete(`/api/channels/${text}`),
    ]) {
      expect((await attempt).status()).toBe(404);
    }
    expect(await (await asThem.get('/api/channels')).text()).not.toContain(secret);
  };
  await expectHidden(eve);
  expect(told.join()).not.toContain(id);
  // The name gives nothing away either, also not when someone wants the same.
  await owner.patch(`/api/guilds/${guild}`, { data: { everyone: ['write', 'voice', 'manage_channels'] } });
  const twin = await request.post('/api/channels', { data: { guild_id: guild, name: plans, kind: 'text' } });
  expect(twin.status()).toBe(201);
  // But then it cannot be opened to everyone under that name.
  expect((await owner.put(`/api/channels/${text}/rules`, { data: [] })).status()).toBe(409);
  await request.delete(`/api/channels/${(await twin.json()).id}`);

  // The owner and admins see it, unless that is turned off. Nobody can lock themselves out.
  await expect(settings.getByLabel('Owner and admins')).toBeChecked();
  await settings.getByLabel('Owner and admins').click();
  await expect(settings.getByRole('alert')).toContainText('You would no longer see this channel yourself');
  await expect(settings.getByLabel('Owner and admins')).toBeChecked();
  await owner.put(`${groups}/${crew}/members/${adaId}`);
  await settings.getByLabel('Owner and admins').uncheck();
  const promote = { data: { role: 'admin' } };
  expect((await owner.put(`/api/guilds/${guild}/members/${eveId}/role`, promote)).status()).toBe(204);
  await expectHidden(eve, plans);
  await settings.getByLabel('Owner and admins').check();
  await expect(eve.page.getByRole('button', { name: plans })).toBeVisible();
  expect((await owner.put(`/api/guilds/${guild}/members/${eveId}/role`, { data: { role: 'member' } })).status()).toBe(204);
  await expect(eve.page.getByRole('button', { name: plans })).toHaveCount(0);
  await expectHidden(eve);

  // Whoever leaves the group loses it at once, together with the call.
  expect((await owner.delete(`${groups}/${crew}/members/${bobId}`)).status()).toBe(204);
  await expect(bob.page.getByRole('button', { name: den })).toHaveCount(0);
  await expect(bob.page.locator('.voice-status')).toHaveCount(0);
  await expectHidden(bob);
  // Also whoever leaves the guild, and does not have it back after coming back.
  await owner.put(`${groups}/${crew}/members/${bobId}`);
  await expect(bob.page.getByRole('button', { name: plans })).toBeVisible();
  expect((await owner.delete(`/api/guilds/${guild}/members/${bobId}`)).status()).toBe(204);
  const invite = await inviteTo(ada.context, guild);
  await bob.context.request.post('/api/guilds/join', { data: { invite } });
  await expectHidden(bob);

  // Without its groups it is left to the owner and admins. Opening it shows it to everyone.
  expect((await owner.delete(`${groups}/${crew}`)).status()).toBe(204);
  expect((await owner.get(`/api/channels/${text}/messages`)).status()).toBe(200);
  await expectHidden(eve);
  await sees.selectOption('Everyone in the guild');
  await expect(eve.page.getByRole('button', { name: plans })).toBeVisible();

  // One channel has to stay for everyone, and guild-wide permissions have no say in this.
  const all = (await (await owner.get('/api/channels')).json()).filter((c: any) => c.guild_id === guild);
  const onlyAdmins = [{ permission: 'view', everyone: false, group_ids: [] }];
  const outcomes = [];
  for (const c of all) {
    outcomes.push((await owner.put(`/api/channels/${c.id}/rules`, { data: onlyAdmins })).status());
  }
  expect(outcomes.filter((status) => status === 400)).toHaveLength(1);
  expect((await owner.patch(`/api/guilds/${guild}`, { data: { everyone: ['view'] } })).status()).toBe(400);
  const old = { data: { guild_id: guild, name: 'x', kind: 'text', private: true } };
  expect((await owner.post('/api/channels', old)).status()).toBe(400);
  expect([...ada.errors, ...bob.errors, ...eve.errors].filter((e) => !e.includes('/rules'))).toEqual([]);
});

test('groups give their members more, and everyone can be given less', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const [adaId, bobId, cemId] = [await idOf(ada), await idOf(bob), await idOf(cem)];
  const id = unique();
  const base = `/api/guilds/${guild}`;
  const { request } = bob.context;
  const owner = ada.context.request;
  const all = await (await owner.get('/api/channels')).json();
  const text = all.find((c: any) => c.guild_id === guild && c.kind === 'text').id;

  // Ada makes a group and puts Bob in it. What it allows shows up for him right away.
  await ada.page.getByRole('button', { name: /^Guild: / }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Guild' });
  await settings.getByLabel('New group').fill('Helpers');
  await settings.getByRole('button', { name: 'Add group' }).click();
  await settings.getByLabel('Add, change and delete channels').check();
  await settings.getByLabel('Delete other people’s messages').check();
  await settings.getByLabel('Remove members').check();
  const add = bob.page.getByRole('button', { name: 'Add channel' });
  await bob.page.getByRole('button', { name: /^Guild: / }).click();
  await expect(bob.page.locator('.members > li')).toHaveCount(3);
  await expect(add).toHaveCount(0);
  await settings.getByRole('group', { name: 'Members of Helpers' }).getByLabel(bob.name).check();
  await expect(add).toBeVisible();
  await expect(settings.locator('.members > li').filter({ hasText: bob.name })).toContainText('Helpers');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/groups.png` });
  await cem.page.getByRole('button', { name: /^Guild: / }).click();
  await expect(cem.page.locator('.members > li')).toHaveCount(3);
  await expect(cem.page.getByRole('button', { name: 'Add channel' })).toHaveCount(0);
  await cem.page.getByRole('dialog', { name: 'Guild' }).getByRole('button', { name: 'Close' }).click();

  await bob.page.getByRole('textbox', { name: 'Channel name' }).fill(`desk-${id}`);
  await add.click();
  await expect(bob.page.getByRole('dialog', { name: 'Guild' })).toBeHidden();
  await expect(bob.page.getByRole('heading', { name: `desk-${id}` })).toBeVisible();
  const post = (who: Person, body: string, files?: string[]) =>
    who.context.request.post(`/api/channels/${text}/messages`, { data: { body, files } });
  const rude = (await (await post(cem, `rude ${id}`)).json()).id;
  expect((await request.delete(`/api/messages/${rude}`)).status()).toBe(204);

  // Nobody can give themselves more, or remove those above them.
  const [group] = (await (await request.get('/api/guilds')).json()).find((g: any) => g.id === guild).groups;
  const groups = `${base}/groups`;
  for (const attempt of [
    request.post(groups, { data: { name: 'x' } }),
    request.patch(`${groups}/${group.id}`, { data: { permissions: ['invite'] } }),
    request.delete(`${groups}/${group.id}`),
    request.put(`${groups}/${group.id}/members/${cemId}`),
    request.delete(`${groups}/${group.id}/members/${bobId}`),
    request.patch(base, { data: { everyone: ['invite'] } }),
    request.patch(base, { data: { name: 'x' } }),
    request.post(`${base}/invites`),
    request.get(`${base}/invites`),
    request.put(`${base}/members/${bobId}/role`, { data: { role: 'admin' } }),
    request.delete(`${base}/members/${adaId}`),
  ]) {
    expect((await attempt).status()).toBe(403);
  }
  const helper = `${groups}/${group.id}/members`;
  expect((await owner.put(`${helper}/${cemId}`)).status()).toBe(204);
  expect((await request.delete(`${base}/members/${cemId}`)).status()).toBe(403);
  expect((await owner.delete(`${helper}/${cemId}`)).status()).toBe(204);

  // Names are unique, and what does not exist is said to be missing.
  expect((await owner.post(groups, { data: { name: ' helpers ' } })).status()).toBe(409);
  expect((await owner.post(groups, { data: { name: 'Everyone' } })).status()).toBe(409);
  const second = (await (await owner.post(groups, { data: { name: 'Guests' } })).json()).id;
  expect((await owner.patch(`${groups}/${second}`, { data: { name: 'HELPERS' } })).status()).toBe(409);
  expect((await owner.patch(`${groups}/${second}`, { data: { name: 'GUESTS' } })).status()).toBe(204);
  expect((await owner.put(`${groups}/${second}/members/${await idOf({ context: inviter! })}`)).status()).toBe(404);
  expect((await owner.delete(`${groups}/${second}`)).status()).toBe(204);
  expect((await owner.put(`${groups}/${second}/members/${bobId}`)).status()).toBe(404);

  // Without the permission to write, everything that writes is gone. Groups can give it back.
  await settings.getByRole('button', { name: 'Group: Helpers' }).click();
  await settings.getByRole('button', { name: 'Group: Everyone' }).click();
  const mine = (await (await post(cem, `mine ${id}`)).json()).id;
  await expect(cem.page.getByText(`mine ${id}`)).toBeVisible();
  const everyone = await post(cem, 'hi @everyone');
  expect((await everyone.json()).everyone).toBe(true);
  await settings.getByLabel('Mention everyone').uncheck();
  await settings.getByLabel('Pin messages').uncheck();
  await expect
    .poll(async () => (await (await post(cem, 'hi @everyone')).json()).everyone)
    .toBe(false);
  await openMenu(cem.page, `mine ${id}`);
  await expect(cem.page.locator('.menu-list').getByRole('button')).toHaveText(['Edit', 'Save for later', 'Remind me', 'Mark as unread', 'Forward', 'Copy link', 'Delete']);
  await cem.page.keyboard.press('Escape');
  await settings.getByLabel('Write messages').uncheck();
  await expect(cem.page.getByText('You can read here, but not write.')).toBeVisible();
  await expect(cem.page.getByRole('textbox', { name: /^Message/ })).toHaveCount(0);
  await expect(cem.page.getByRole('button', { name: 'Reply' })).toHaveCount(0);
  if (process.env.SHOTS) await cem.page.screenshot({ path: `${process.env.SHOTS}/read-only.png` });
  const asCem = cem.context.request;
  for (const attempt of [
    post(cem, 'x'),
    asCem.patch(`/api/messages/${mine}`, { data: { body: 'x' } }),
    asCem.put(`/api/messages/${mine}/pin`),
    asCem.post(`/api/channels/${text}/files?name=a.txt`, { data: 'x' }),
    asCem.post(`/api/channels/${text}/scheduled`, { data: { body: 'x', send_at: Date.now() + 60_000 } }),
  ]) {
    expect((await attempt).status()).toBe(403);
  }
  expect((await post(bob, 'x')).status()).toBe(403);
  await owner.patch(`${groups}/${group.id}`, { data: { permissions: ['write'] } });
  expect((await post(bob, 'back')).status()).toBe(201);
  await expect(add).toHaveCount(0);

  // Whoever may no longer be in calls leaves the one they are in, and cannot come back.
  await joinVoice(cem.page);
  await joinVoice(bob.page);
  await expect(bob.page.locator('.people li')).toHaveCount(2);
  await owner.patch(`${groups}/${group.id}`, { data: { permissions: ['voice'] } });
  await settings.getByLabel('Join calls').uncheck();
  await expect(cem.page.locator('.voice-status')).toHaveCount(0);
  await expect(bob.page.locator('.people li')).toHaveText([new RegExp(bob.name)]);
  await expect(cem.page.getByRole('button', { name: 'Join voice' })).toHaveCount(0);
  await expect(cem.page.getByText('You are not allowed to join calls here.')).toBeVisible();
  expect((await owner.delete(`${helper}/${bobId}`)).status()).toBe(204);
  await expect(bob.page.locator('.voice-status')).toHaveCount(0);

  // Nobody comes back into the groups they were in.
  await owner.put(`${helper}/${bobId}`);
  expect((await request.delete(`${base}/members/me`)).status()).toBe(204);
  const invite = await inviteTo(ada.context, guild);
  const back = await (await request.post('/api/guilds/join', { data: { invite } })).json();
  expect(back.groups[0].member_ids).toEqual([]);
  expect(back.everyone).toEqual([]);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('a channel can have permissions of its own', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const id = unique();
  const owner = ada.context.request;
  const groups = `/api/guilds/${guild}/groups`;
  const group = async (name: string, permissions: string[]) =>
    (await (await owner.post(groups, { data: { name, permissions } })).json()).id;
  const press = await group('Press', []);
  await owner.put(`${groups}/${press}/members/${await idOf(bob)}`);
  const create = async (kind: string, name: string) =>
    (await (await owner.post('/api/channels', { data: { guild_id: guild, name, kind } })).json()).id;
  const [news, stage] = [await create('text', `news-${id}`), await create('voice', `stage-${id}`)];
  const post = async (who: Person, channel: string, body: string) =>
    (await who.context.request.post(`/api/channels/${channel}/messages`, { data: { body } })).status();
  for (const { page } of people) await page.getByRole('button', { name: `news-${id}` }).click();

  // Only the press writes the news. That shows up right away.
  await ada.page.getByRole('button', { name: 'Channel settings' }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Channel settings' });
  await settings.getByRole('combobox', { name: 'Who may write messages' }).selectOption('Only some groups');
  await expect(settings).toContainText('For now, only the owner and admins.');
  await expect(bob.page.getByText('You can read here, but not write.')).toBeVisible();
  expect(await post(bob, news, 'x')).toBe(403);
  await settings.getByLabel('Press').check();
  await expect(bob.page.getByRole('textbox', { name: /^Message/ })).toBeVisible();
  await expect(cem.page.getByText('You can read here, but not write.')).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/channel-rules.png` });
  await say(bob.page, `headline ${id}`);
  await expect(cem.page.getByText(`headline ${id}`)).toBeVisible();
  expect(await post(cem, news, 'x')).toBe(403);
  expect(await post(ada, news, 'from the owner')).toBe(201);
  await cem.page.getByRole('button', { name: 'general' }).click();
  await say(cem.page, `elsewhere ${id}`);
  await expect(message(cem.page, `elsewhere ${id}`)).toBeVisible();

  // Only the owner and admins choose, also not those who manage channels.
  const all = [{ permission: 'write', everyone: true, group_ids: [] }];
  const set = (who: Person, channel: string, data: unknown) =>
    who.context.request.put(`/api/channels/${channel}/rules`, { data });
  await owner.patch(`${groups}/${press}`, { data: { permissions: ['manage_channels'] } });
  expect((await bob.context.request.patch(`/api/channels/${news}`, { data: { topic: 'x' } })).status()).toBe(204);
  expect((await set(bob, news, all)).status()).toBe(403);
  const bobSettings = bob.page.getByRole('dialog', { name: 'Channel settings' });
  await bob.page.getByRole('button', { name: 'Channel settings' }).click();
  await expect(bobSettings.getByRole('button', { name: 'Save' })).toBeVisible();
  await expect(bobSettings.getByText('Who may write')).toHaveCount(0);
  await bobSettings.getByRole('button', { name: 'Close' }).click();
  expect((await set(ada, stage, all)).status()).toBe(400);
  expect((await set(ada, news, [...all, ...all])).status()).toBe(400);
  expect((await set(ada, news, [{ ...all[0], group_ids: [news] }])).status()).toBe(404);

  // A channel can also allow what the guild does not.
  await owner.patch(`/api/guilds/${guild}`, { data: { everyone: [] } });
  const general = (await (await owner.get('/api/channels')).json()).find(
    (c: any) => c.guild_id === guild && c.name === 'general',
  ).id;
  expect(await post(cem, general, 'x')).toBe(403);
  expect((await set(ada, general, all)).status()).toBe(204);
  expect(await post(cem, general, `open ${id}`)).toBe(201);

  // The same for calls. Whoever may no longer be in one leaves it.
  const voice = (group_ids: string[], everyone = false) => [{ permission: 'voice', everyone, group_ids }];
  expect((await set(ada, stage, voice([], true))).status()).toBe(204);
  await joinVoice(cem.page, `stage-${id}`);
  await joinVoice(bob.page, `stage-${id}`);
  await expect(bob.page.locator('.people li')).toHaveCount(2);
  expect((await set(ada, stage, voice([press]))).status()).toBe(204);
  await expect(cem.page.locator('.voice-status')).toHaveCount(0);
  await expect(cem.page.getByText('You are not allowed to join calls here.')).toBeVisible();
  await expect(bob.page.locator('.people li')).toHaveText([new RegExp(bob.name)]);

  // Without the group, nobody is left but the owner and admins.
  expect((await owner.delete(`${groups}/${press}`)).status()).toBe(204);
  await expect(bob.page.locator('.voice-status')).toHaveCount(0);
  expect(await post(bob, news, 'x')).toBe(403);
  const after = (await (await owner.get('/api/channels')).json()).find((c: any) => c.id === news);
  expect(after.rules).toEqual([{ permission: 'write', everyone: false, group_ids: [], admins: true }]);
  await settings.getByRole('combobox', { name: 'Who may write messages' }).selectOption('Everyone');
  await expect.poll(() => post(bob, news, 'back')).toBe(201);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('topics and pinned messages are there for everyone, and lead back in time', async ({ browser }) => {
  const { people } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  await ada.page.getByRole('button', { name: 'Channel settings' }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Channel settings' });
  await settings.getByLabel('Topic').fill(`All about ${id}`);
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toBeHidden();
  await expect(bob.page.getByRole('button', { name: `Topic: All about ${id}` })).toBeVisible();

  await say(ada.page, `rules ${id}`);
  await reply(bob.page, `rules ${id}`, `detail ${id}`);
  const channel = (await (await ada.context.request.get('/api/channels')).json()).find(
    (c: any) => c.topic === `All about ${id}`,
  ).id;
  await act(bob.page, `rules ${id}`, 'Pin');
  await expect(message(ada.page, `rules ${id}`)).toContainText('pinned');
  await act(bob.page, `detail ${id}`, 'Pin');
  for (let i = 1; i <= 130; i++) {
    await ada.context.request.post(`/api/channels/${channel}/messages`, { data: { body: `line ${i}` } });
  }
  await bob.page.reload();
  await expect(bob.page.getByText('line 130', { exact: true })).toBeInViewport();

  // From the list to the message, which is a reply far back in time.
  await bob.page.getByRole('button', { name: 'Pinned messages' }).click();
  const pins = bob.page.getByRole('dialog', { name: 'Pinned messages' });
  await expect(pins.getByRole('listitem')).toHaveCount(2);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/pins.png` });
  await pins.getByRole('button', { name: `detail ${id}` }).click();
  await expect(message(bob.page, `detail ${id}`)).toBeInViewport();
  await expect(bob.page.getByText('line 25', { exact: true })).toBeAttached();
  await expect(bob.page.getByText('line 26', { exact: true })).toHaveCount(0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/jumped.png` });

  // New messages wait at the end, and reading on works as well.
  await say(ada.page, `meanwhile ${id}`);
  await bob.page.getByRole('button', { name: 'Load newer messages' }).click();
  await expect(bob.page.getByText('line 75', { exact: true })).toBeAttached();
  await expect(bob.page.getByText(`meanwhile ${id}`)).toHaveCount(0);
  await bob.page.getByRole('button', { name: 'Jump to the newest messages' }).click();
  await expect(bob.page.getByText(`meanwhile ${id}`)).toBeInViewport();
  await expect(bob.page.getByRole('button', { name: 'Load newer messages' })).toHaveCount(0);

  // Deleted messages are not pinned any more.
  await ada.page.getByRole('button', { name: 'Pinned messages' }).click();
  await ada.page.getByRole('button', { name: `rules ${id}` }).last().click();
  await act(ada.page, `rules ${id}`, 'Delete');
  const left = await (await bob.context.request.get(`/api/channels/${channel}/pins`)).json();
  expect(left.map((m: any) => m.body)).toEqual([`detail ${id}`]);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('markup in messages is shown as text', async ({ browser }) => {
  const { page, errors } = await newUser(browser, 'eve');
  const text = `<img src=x onerror=alert(1)> ${unique()}`;
  await say(page, text);
  await expect(page.getByText(text)).toBeVisible();
  await expect(message(page, text).locator('img')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('messages can be formatted, by hand or with buttons', async ({ browser }) => {
  const { page, errors } = await newUser(browser, 'eve');
  const id = unique();
  const box = page.getByRole('textbox', { name: /^Message #/ });
  const last = page.locator('article .body').last();

  await box.fill(
    `**loud ${id}** and _soft_ and ~~wrong~~, 2 * 3 * 4 in snake_case_name\n` +
      `- see https://example.org/a_b_c\n- \`<b>**x**</b>\`\n> said before\n\`\`\`\nlet x = '**';\n\`\`\``,
  );
  await box.press('Enter');
  await expect(last.locator('strong')).toHaveText([`loud ${id}`]);
  await expect(last.locator('em')).toHaveText(['soft']);
  await expect(last.locator('s')).toHaveText(['wrong']);
  await expect(last).toContainText('2 * 3 * 4 in snake_case_name');
  await expect(last.locator('li')).toHaveText(['see https://example.org/a_b_c', '<b>**x**</b>']);
  await expect(last.locator('li a')).toHaveAttribute('href', 'https://example.org/a_b_c');
  await expect(last.locator('blockquote')).toHaveText('said before');
  await expect(last.locator('pre')).toHaveText("let x = '**';");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/format.png` });

  // The buttons mark what is selected, and unmark it again.
  await page.getByRole('button', { name: 'Formatting' }).click();
  const bar = page.getByRole('toolbar', { name: 'Formatting' });
  await box.fill('one two');
  await box.press('Shift+Control+ArrowLeft');
  await bar.getByRole('button', { name: 'Bold' }).click();
  await expect(box).toHaveValue('one **two**');
  await bar.getByRole('button', { name: 'Bold' }).click();
  await expect(box).toHaveValue('one two');
  await box.press('Control+i');
  await expect(box).toHaveValue('one _two_');
  await bar.getByRole('button', { name: 'Quote' }).click();
  await expect(box).toHaveValue('> one _two_');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/format-bar.png` });
  await box.press('Control+z');
  await expect(box).toHaveValue('one _two_');
  expect(errors).toEqual([]);
});

test('mentions stand out, and every channel can be louder or quieter', async ({ browser }) => {
  const { people, name: guild } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const id = unique();
  const crew = ada.page.getByRole('button', { name: guild, exact: true });
  const general = (who: Person) => who.page.getByRole('button', { name: 'general', exact: true });
  const box = bob.page.getByRole('textbox', { name: /^Message #/ });

  // Suggestions appear while writing, and can be chosen with the keyboard.
  await box.pressSequentially(`hey @${ada.name.slice(0, 4)}`);
  const list = bob.page.getByRole('listbox', { name: 'People to mention' });
  await expect(list.getByRole('option')).toHaveText([new RegExp(ada.name)]);
  await box.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(box).toHaveValue(`hey @${ada.name} `);
  await box.pressSequentially('and @');
  await expect(list.getByRole('option')).toHaveCount(3);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/suggestions.png` });
  await box.press('Escape');
  await expect(list).toHaveCount(0);

  await ada.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await cem.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await box.fill(`hey @${ada.name.toUpperCase()}, mail me@${cem.name} ${id}`);
  await box.press('Enter');
  await expect(crew.locator('.pings')).toHaveText('1');
  const cems = cem.page.getByRole('button', { name: guild, exact: true });
  await expect(cems).toHaveClass(/unread/);
  await expect(cems.locator('.pings')).toHaveCount(0);
  await say(bob.page, `@everyone, lunch ${id}`);
  await expect(crew.locator('.pings')).toHaveText('2');
  await expect(cems.locator('.pings')).toHaveText('1');
  // The count is kept on the server.
  await ada.page.reload();
  await expect(crew.locator('.pings')).toHaveText('2');
  await crew.click();
  await expect(crew.locator('.pings')).toHaveCount(0);
  await expect(ada.page.locator('.for-us .mention.own')).toHaveText([
    `@${ada.name.toUpperCase()}`,
    '@everyone',
  ]);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/mentions.png` });

  // A reply is meant for whom it answers.
  await say(ada.page, `question ${id}`);
  await ada.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await reply(bob.page, `question ${id}`, `answer ${id}`);
  await expect(crew.locator('.pings')).toHaveText('1');
  await crew.click();

  // Quiet channels do not show up as unread, not even with a mention.
  await ada.page.getByRole('button', { name: 'Notify me of' }).click();
  await ada.page.getByRole('button', { name: 'Nothing' }).click();
  await expect(general(ada)).toHaveClass(/muted/);
  await ada.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
  await say(bob.page, `@${ada.name} psst ${id}`);
  await expect(cems).toHaveClass(/unread/);
  await expect(crew).not.toHaveClass(/unread/);
  await ada.page.reload();
  await expect(ada.page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
  await expect(crew).not.toHaveClass(/unread/);

  // Nobody can take the name that means everyone.
  const invite = await newInvite(browser);
  const data = { name: 'Everyone', password: PASSWORD, invite };
  expect((await ada.context.request.post('/api/register', { data })).status()).toBe(400);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('a whole group can be mentioned', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const id = unique();
  const owner = ada.context.request;
  const base = `/api/guilds/${guild}`;
  const group = (await (await owner.post(`${base}/groups`, { data: { name: 'Night Shift' } })).json()).id;
  await owner.put(`${base}/groups/${group}/members/${await idOf(bob)}`);
  const crew = (who: Person) => who.page.getByRole('button', { name, exact: true });
  for (const who of [bob, cem]) {
    await who.page.getByRole('button', { name: 'Open Comms', exact: true }).click();
    await expect(who.page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
  }

  const box = ada.page.getByRole('textbox', { name: /^Message #/ });
  await box.pressSequentially('hey @nig');
  const option = ada.page.getByRole('option');
  await expect(option).toHaveText([/Night Shift.*Group with 1 member/]);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/group-suggestion.png` });
  await box.press('Enter');
  await expect(box).toHaveValue('hey @Night Shift ');
  await box.pressSequentially(`wake up ${id}`);
  await box.press('Enter');

  // Only those in the group are told, and the count is kept on the server.
  await expect(crew(bob).locator('.pings')).toHaveText('1');
  await expect(crew(cem)).toHaveClass(/unread/);
  await expect(crew(cem).locator('.pings')).toHaveCount(0);
  await bob.page.reload();
  await expect(crew(bob).locator('.pings')).toHaveText('1');
  for (const who of [bob, cem]) await crew(who).click();
  await expect(bob.page.locator('.for-us .mention.own')).toHaveText('@Night Shift');
  await expect(cem.page.locator('.mention')).toHaveText('@Night Shift');
  await expect(cem.page.locator('.for-us')).toHaveCount(0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/group-mention.png` });

  // The same permission as for everyone, and only for those who see the channel.
  await owner.patch(base, { data: { everyone: ['write'] } });
  await say(cem.page, `@Night Shift, no ${id}`);
  await expect(bob.page.getByText(`@Night Shift, no ${id}`)).toBeVisible();
  await expect(bob.page.locator('.mention')).toHaveCount(1);
  const made = await owner.post('/api/channels', { data: { guild_id: guild, name: 'secret', kind: 'text' } });
  const secret = (await made.json()).id;
  const other = (await (await owner.post(`${base}/groups`, { data: { name: 'Bosses' } })).json()).id;
  const view = [{ permission: 'view', everyone: false, group_ids: [other], admins: true }];
  expect((await owner.put(`/api/channels/${secret}/rules`, { data: view })).status()).toBe(204);
  const hidden = await owner.post(`/api/channels/${secret}/messages`, { data: { body: '@night shift' } });
  expect(await hidden.json()).toMatchObject({ in_groups: [], groups: [{ name: 'Night Shift' }] });
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

/** A file with a picture in it. */
const picture = async (page: Page, name: string, width: number, height: number) => {
  const data = await page.evaluate(
    ([w, h]) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
      const context = canvas.getContext('2d')!;
      context.fillStyle = 'teal';
      context.fillRect(0, 0, w!, h! / 2);
      return canvas.toDataURL('image/png').split(',')[1]!;
    },
    [width, height],
  );
  return { name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
};

test('files can be sent, seen by who can see the message, and are deleted with it', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const eve = await newUser(browser, 'eve');
  const id = unique();
  const attach = async (page: Page, files: Parameters<Locator['setInputFiles']>[0]) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach files' }).first().click();
    await (await chooser).setFiles(files as any);
  };
  const waiting = ada.page.getByRole('list', { name: 'Files to send' }).getByRole('listitem');

  // Several at once, more than one piece long, without any text.
  const large = Buffer.alloc(2_500_000, `${id} `);
  await attach(ada.page, [
    await picture(ada.page, 'wide.png', 1600, 400),
    { name: `Ölçü ${id}.csv`, mimeType: 'text/csv', buffer: large },
    { name: 'mistake.txt', mimeType: 'text/plain', buffer: Buffer.from('no') },
  ]);
  await expect(waiting).toHaveCount(3);
  await ada.page.getByRole('button', { name: 'Remove mistake.txt' }).click();
  await expect(waiting).toHaveCount(2);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/pending.png` });
  await ada.page.getByRole('button', { name: 'Send' }).click();
  await expect(waiting).toHaveCount(0);

  const sent = bob.page.locator('article').last();
  const image = sent.getByRole('button', { name: 'Open wide.png' }).getByRole('img');
  await expect.poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1600);
  const box = (await image.boundingBox())!;
  expect(Math.round(box.width / box.height)).toBe(4);
  const link = sent.getByRole('link', { name: `Ölçü ${id}.csv` });
  const download = bob.page.waitForEvent('download');
  await link.click();
  expect((await download).suggestedFilename()).toBe(`Ölçü ${id}.csv`);
  const path = `${(await link.getAttribute('href'))!.split('?')[0]}`;
  expect((await (await bob.context.request.get(path)).body()).equals(large)).toBe(true);
  const part = await bob.context.request.get(path, { headers: { Range: 'bytes=1048570-1048589' } });
  expect(part.status()).toBe(206);
  expect(part.headers()['content-range']).toBe('bytes 1048570-1048589/2500000');
  expect((await part.body()).equals(large.subarray(1048570, 1048590))).toBe(true);
  // Only pictures, video and sound are shown by the browser itself.
  const headers = (await bob.context.request.get(path)).headers();
  expect(headers['content-type']).toBe('application/octet-stream');
  expect(headers['content-disposition']).toMatch(/^attachment/);
  expect(headers['content-security-policy']).toContain('sandbox');

  await sent.getByRole('button', { name: 'Open wide.png' }).click();
  await expect(bob.page.getByRole('dialog', { name: 'wide.png' })).toBeVisible();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/viewer.png` });
  await bob.page.getByRole('dialog', { name: 'wide.png' }).getByRole('button', { name: 'Close' }).click();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/files.png` });

  // Pasting and dropping work too.
  await ada.page.getByRole('textbox', { name: /^Message #/ }).fill(`two more ${id}`);
  for (const event of ['paste', 'drop']) {
    await ada.page.evaluate((event) => {
      const data = new DataTransfer();
      data.items.add(new File(['x'], `${event}.zip`, { type: 'application/zip' }));
      const init = { bubbles: true, cancelable: true };
      const input = document.querySelector('.composer textarea')!;
      if (event === 'paste') input.dispatchEvent(new ClipboardEvent(event, { ...init, clipboardData: data }));
      else input.dispatchEvent(new DragEvent(event, { ...init, dataTransfer: data }));
    }, event);
    await expect(ada.page.getByRole('button', { name: `Remove ${event}.zip` })).toBeVisible();
  }
  await ada.page.getByRole('button', { name: 'Send' }).click();
  const second = message(bob.page, `two more ${id}`);
  await expect(second.locator('.file a')).toHaveText(['paste.zip', 'drop.zip']);

  // Nobody else can get at a file, or send it as their own.
  expect((await eve.context.request.get(path)).status()).toBe(404);
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  const upload = await ada.context.request.post(`/api/channels/${channel}/files?name=own.txt`, {
    headers: { 'Content-Type': 'text/plain' },
    data: Buffer.from('own'),
  });
  expect(upload.status()).toBe(201);
  const own = (await upload.json()).id;
  expect((await bob.context.request.get(`/api/files/${own}`)).status()).toBe(404);
  expect((await bob.context.request.delete(`/api/files/${own}`)).status()).toBe(204);
  const send = (who: Person, files: string[]) =>
    who.context.request.post(`/api/channels/${channel}/messages`, { data: { body: '', files } });
  expect((await send(bob, [own])).status()).toBe(404);
  expect((await send(ada, [own, own])).status()).toBe(404);
  expect((await send(ada, [])).status()).toBe(400);
  expect((await send(ada, [own])).status()).toBe(201);
  expect((await send(ada, [own])).status()).toBe(404);
  expect((await eve.context.request.post(`/api/channels/${channel}/files?name=x`, { data: 'x' })).status()).toBe(404);

  // Deleting the message deletes its files.
  await ada.page.locator('article').filter({ hasText: `Ölçü ${id}.csv` }).hover();
  await ada.page
    .locator('article')
    .filter({ hasText: `Ölçü ${id}.csv` })
    .getByRole('button', { name: 'More', exact: true })
    .click();
  await ada.page.locator('.menu-list').getByRole('button', { name: 'Delete' }).click();
  await expect(bob.page.getByRole('link', { name: `Ölçü ${id}.csv` })).toHaveCount(0);
  expect((await bob.context.request.get(path)).status()).toBe(404);
  expect([...ada.errors, ...bob.errors, ...eve.errors]).toEqual([]);
});

test('messages can be found again, but only by who can see them', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  await say(ada.page, `Işıklı ŞEHİR **${id}** (100%)`);
  await say(ada.page, `another ${id}`);
  await reply(ada.page, `another ${id}`, `deep reply ${id}`);
  await openChat(ada.page, bob.name);
  await say(ada.page, `between us ${id}`);

  await bob.page.keyboard.press('Control+k');
  const dialog = bob.page.getByRole('dialog', { name: 'Search' });
  const box = dialog.getByRole('searchbox', { name: 'Search messages' });
  const results = dialog.getByRole('listitem');
  await box.fill(id);
  await expect(results).toHaveCount(4);
  await expect(results.first()).toContainText(ada.name);
  await box.fill(`${id} isikli sehir`);
  await expect(results).toHaveCount(1);
  await expect(results).toContainText('#general · Crew');
  await box.fill(`(100%) ${id.toUpperCase()}`);
  await expect(results).toHaveCount(1);
  await box.fill(`.* ${id}`);
  await expect(dialog).toContainText('Nothing found');
  await box.fill(id);
  await dialog.getByLabel('Where').selectOption({ label: 'general' });
  await expect(results).toHaveCount(3);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/search.png` });

  // A reply is shown in its place.
  await results.filter({ hasText: 'deep reply' }).getByRole('button').click();
  await expect(dialog).toBeHidden();
  await expect(message(bob.page, `deep reply ${id}`)).toBeInViewport();

  // Others find nothing, also when they name the guild.
  const eve = await newUser(browser, 'eve');
  for (const more of ['', `&guild=${guild}`]) {
    const answer = await eve.context.request.get(`/api/search?text=${id}${more}`);
    expect((await answer.json()).messages).toEqual([]);
  }
  expect((await eve.context.request.get('/api/search?text=%20')).status()).toBe(400);

  // Older ones come in portions.
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  for (let i = 0; i < 31; i++) {
    await ada.context.request.post(`/api/channels/${channel}/messages`, { data: { body: `many ${id} ${i}` } });
  }
  await bob.page.getByRole('button', { name: 'Search' }).click();
  await box.fill(`many ${id}`);
  await expect(results).toHaveCount(30);
  await dialog.getByRole('button', { name: 'Show older ones' }).click();
  await expect(results).toHaveCount(31);
  await expect(results.last()).toContainText(`many ${id} 0`);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('a guild has an icon, which those who may change the guild choose', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const button = bob.page.getByRole('button', { name, exact: true });
  const icon = button.locator('img');
  await expect(button).toHaveText(/^\S{1,2}$/);

  // Everyone sees it at once, cut to a small square that is still transparent.
  const window = await openGuild(ada.page, name);
  const picker = window.getByLabel('Icon of the guild');
  await picker.setInputFiles({ name: 'no.png', mimeType: 'image/png', buffer: Buffer.from('no') });
  await expect(window.getByRole('alert')).toHaveText('Your browser cannot read that picture');
  await picker.setInputFiles(await picture(ada.page, 'icon.png', 900, 400));
  await expect(window.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => icon.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(192);
  const alpha = await icon.evaluate((i: HTMLImageElement) => {
    const context = document.createElement('canvas').getContext('2d')!;
    context.drawImage(i, 0, 0);
    return [context.getImageData(9, 9, 1, 1).data[3], context.getImageData(9, 140, 1, 1).data[3]];
  });
  expect(alpha).toEqual([255, 0]);
  const first = (await icon.getAttribute('src'))!;
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/guild-icon.png` });

  // The one before is deleted.
  await picker.setInputFiles(await picture(ada.page, 'new.png', 300, 300));
  await expect(icon).not.toHaveAttribute('src', first);
  expect((await bob.context.request.get(first)).status()).toBe(404);

  // Others see it in the window, but cannot change it unless they are allowed to.
  const seen = await openGuild(bob.page, name);
  await expect(seen.locator('.guild-sign img')).toBeVisible();
  await expect(seen.getByRole('button', { name: 'Change icon' })).toHaveCount(0);
  const url = `/api/guilds/${guild}/icon`;
  const png = (await picture(ada.page, 'x.png', 8, 8)).buffer;
  const set = async (who: Person, data: Buffer) => (await who.context.request.put(url, { data })).status();
  const eve = await newUser(browser, 'eve');
  expect(await set(bob, png)).toBe(403);
  expect((await bob.context.request.delete(url)).status()).toBe(403);
  expect(await set(eve, png)).toBe(404);
  expect(await set(ada, Buffer.from('<svg/>'))).toBe(400);
  expect(await set(ada, Buffer.concat([png, Buffer.alloc(300_000)]))).toBe(413);
  await ada.context.request.patch(`/api/guilds/${guild}`, { data: { everyone: ['write', 'manage_guild'] } });
  await seen.getByRole('button', { name: 'Remove icon' }).click();
  await expect(ada.page.getByRole('button', { name, exact: true }).locator('img')).toHaveCount(0);
  await expect(button).toHaveText(/^\S{1,2}$/);

  // It is still there after a reload, and goes away with the guild.
  expect(await set(bob, png)).toBe(204);
  await bob.page.reload();
  await expect(icon).toBeVisible();
  const last = (await icon.getAttribute('src'))!;
  await ada.context.request.post(`/api/guilds/${guild}/delete`, { data: { password: PASSWORD } });
  await expect(button).toHaveCount(0);
  expect((await bob.context.request.get(last)).status()).toBe(404);
  expect([...ada.errors, ...bob.errors, ...eve.errors]).toEqual([]);
});

test('people see pictures, who is there and who is writing', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  await say(ada.page, `hello ${id}`);
  const face = message(bob.page, `hello ${id}`).locator('.avatar img');
  await expect(face).toHaveCount(0);

  // A picture shows up everywhere at once, cut to a small square.
  await ada.page.getByRole('button', { name: `Account: ${ada.name}` }).click();
  const account = ada.page.getByRole('dialog', { name: 'Account' });
  const picker = account.getByLabel('Picture', { exact: true });
  await picker.setInputFiles({ name: 'no.png', mimeType: 'image/png', buffer: Buffer.from('no') });
  await expect(account.getByRole('alert')).toHaveText('Your browser cannot read that picture');
  await picker.setInputFiles(await picture(ada.page, 'me.png', 900, 400));
  await expect(account.getByRole('alert')).toHaveCount(0);
  await expect(face).toHaveCount(1);
  await expect.poll(() => face.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(256);
  const first = (await face.getAttribute('src'))!;
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/account.png` });
  await picker.setInputFiles(await picture(ada.page, 'new.png', 300, 300));
  await expect(face).not.toHaveAttribute('src', first);
  expect((await bob.context.request.get(first)).status()).toBe(404);
  await account.getByRole('button', { name: 'Close' }).click();
  for (const [data, status] of [[Buffer.from('<svg/>'), 400], [Buffer.alloc(70_000, 0xff), 413]] as const) {
    expect((await ada.context.request.put('/api/me/picture', { data })).status()).toBe(status);
  }

  // In a call all of it is in its tile, which is square too, and off the name below.
  const data = { guild_id: guild, name: 'Lounge', kind: 'voice' };
  await ada.context.request.post('/api/channels', { data });
  await joinVoice(ada.page);
  const tile = ada.page.locator('.people .avatar');
  await expect(tile.locator('img')).toBeVisible();
  const [outer, inner] = await tile.evaluate((t) =>
    [t, t.querySelector('img')!].map((e) => [e.clientWidth, e.clientHeight]),
  );
  expect(inner).toEqual(outer);
  expect(outer![0]).toBe(outer![1]);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/call-picture.png` });
  await ada.page.getByRole('button', { name: 'Leave voice' }).first().click();
  await ada.page.getByRole('button', { name: 'general' }).click();

  // Writing shows, but not for oneself, and stops when the message is there.
  const writing = bob.page.getByText(`${ada.name} is typing…`);
  await ada.page.getByRole('textbox', { name: /^Message #/ }).pressSequentially('wait');
  await expect(writing).toBeVisible();
  await expect(ada.page.getByText('is typing…')).toHaveCount(0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/typing.png` });
  await ada.page.getByRole('button', { name: 'Send' }).click();
  await expect(writing).toHaveCount(0);
  await ada.page.getByRole('textbox', { name: /^Message #/ }).fill('never mind');
  await expect(writing).toBeVisible();
  await expect(writing).toHaveCount(0, { timeout: 8000 });

  // Someone from outside cannot get into it by naming the channel.
  const eve = await newUser(browser, 'eve');
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  await eve.page.evaluate(async (channel_id) => {
    const socket = new WebSocket(`ws://${location.host}/api/ws`);
    await new Promise((resolve) => (socket.onopen = resolve));
    socket.send(JSON.stringify({ type: 'typing', channel_id }));
  }, channel);
  await bob.page.waitForTimeout(500);
  await expect(bob.page.getByText('is typing…')).toHaveCount(0);

  await openChat(bob.page, ada.name);
  const chat = bob.page.getByRole('navigation').getByRole('button', { name: ada.name });
  await expect(chat.getByRole('img', { name: 'Online' })).toBeVisible();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/online.png` });
  // Loading the app again is not worth telling.
  await ada.page.reload();
  await bob.page.waitForTimeout(2000);
  await expect(chat.getByRole('img', { name: 'Online' })).toBeVisible();
  await ada.page.goto('/api/me'); // Any page that is not the app.
  await expect(chat.getByRole('img', { name: 'Offline' })).toBeVisible({ timeout: 25_000 });
  await ada.page.goto('/');
  await expect(chat.getByRole('img', { name: 'Online' })).toBeVisible();
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('channels are sorted into sections and can be archived', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const owner = ada.context.request;
  const create = async (name: string, kind: string) =>
    (await (await owner.post('/api/channels', { data: { guild_id: guild, name, kind } })).json()).id;
  const [plans, studio] = [await create('plans', 'text'), await create('studio', 'voice')];
  const window = ada.page.getByRole('dialog', { name: 'Guild' });
  const list = window.getByRole('list', { name: 'Channel sections' }).getByRole('textbox');
  const names = () => list.evaluateAll((all) => all.map((i) => (i as HTMLInputElement).value));
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  for (const section of ['Work', 'Fun']) {
    await window.getByLabel('Name of the new section').fill(section);
    await window.getByRole('button', { name: 'Add section' }).click();
    await expect(window.getByLabel(`Name of ${section}`)).toBeVisible();
  }
  await window.getByLabel('Name of the new section').fill('work');
  await window.getByRole('button', { name: 'Add section' }).click();
  await expect(window.getByRole('alert')).toHaveText('There is already a section with that name');
  await window.getByRole('button', { name: 'Move Fun up' }).click();
  await expect.poll(names).toEqual(['Fun', 'Work']);
  await window.getByLabel('Name of Work').fill('Projects');
  await window.getByLabel('Name of Work').press('Enter');
  await expect(window.getByLabel('Name of Projects')).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/sections-guild.png` });
  await window.getByRole('button', { name: 'Close' }).click();

  // A channel is put into one in its settings, for everyone.
  const settings = ada.page.getByRole('dialog', { name: 'Channel settings' });
  const change = async (channel: string, action: () => Promise<void>) => {
    await ada.page.getByRole('navigation', { name: 'Channels' }).getByRole('button', { name: channel }).click();
    await ada.page.getByRole('button', { name: 'Channel settings' }).click();
    await action();
    await expect(settings).toBeHidden();
  };
  for (const channel of ['plans', 'studio']) {
    await change(channel, async () => {
      await settings.getByLabel('Section').selectOption('Projects');
      await settings.getByRole('button', { name: 'Save' }).click();
    });
  }
  const section = bob.page.getByRole('region', { name: 'Projects' });
  const channels = section.locator('.channel .name');
  await expect(channels).toHaveText(['plans', 'studio']);
  await expect(bob.page.getByRole('region', { name: 'Fun' })).toHaveCount(0);

  // Folded, it only shows what is new, also after opening the app again.
  await section.getByRole('button', { name: 'Projects' }).click();
  await expect(channels).toHaveCount(0);
  await ada.page.getByRole('button', { name: 'plans' }).click();
  await say(ada.page, `kept ${id}`);
  await expect(channels).toHaveText(['plans']);
  await bob.page.reload();
  await expect(channels).toHaveText(['plans']);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/sections.png` });
  await section.getByRole('button', { name: 'plans' }).click();
  await section.getByRole('button', { name: 'Projects' }).click();
  await expect(channels).toHaveText(['plans', 'studio']);

  // Archiving ends the call and leaves only reading.
  await section.getByRole('button', { name: 'studio' }).click();
  await bob.page.getByRole('button', { name: /^Join/ }).click(HELD);
  await expect(bob.page.getByRole('button', { name: 'Leave' }).first()).toBeVisible();
  const archive = () => settings.getByRole('button', { name: 'Archive', exact: true }).click();
  await change('studio', archive);
  await expect(bob.page.getByText('This channel is archived.')).toBeVisible();
  await expect(bob.page.getByText('The call ended because studio was archived')).toBeVisible();
  await expect(bob.page.getByRole('button', { name: 'Leave' })).toHaveCount(0);
  await section.getByRole('button', { name: 'plans' }).click();
  await change('plans', archive);
  await expect(section).toHaveCount(0);
  await expect(bob.page.getByText('This channel is archived. You can still read it.')).toBeVisible();
  await expect(message(bob.page, `kept ${id}`)).toBeVisible();
  await expect(bob.page.getByRole('button', { name: 'Add reaction' })).toHaveCount(0);
  const put = bob.page.getByRole('region', { name: 'Archived' });
  await expect(put.locator('.channel .name')).toHaveText(['plans']); // Because it is open.
  await put.getByRole('button', { name: 'Archived' }).click();
  await expect(put.locator('.channel .name')).toHaveText(['plans', 'studio']);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/archived.png` });

  // The server refuses it too, even for the owner.
  const { messages: [kept] } = await (await owner.get(`/api/channels/${plans}/messages`)).json();
  const of = `/api/messages/${kept.id}`;
  expect((await owner.post(`/api/channels/${plans}/messages`, { data: { body: 'x' } })).status()).toBe(403);
  expect((await owner.post(`/api/channels/${plans}/files?name=x`, { data: 'x' })).status()).toBe(403);
  expect((await owner.patch(of, { data: { body: 'x' } })).status()).toBe(403);
  expect((await owner.put(`${of}/pin`)).status()).toBe(403);
  expect((await owner.put(`${of}/reactions/${encodeURIComponent('👍')}`)).status()).toBe(403);
  // Only those who manage channels do any of this, and one open channel for everyone stays.
  const other = bob.context.request;
  expect((await other.delete(`/api/channels/${plans}/archive`)).status()).toBe(403);
  expect((await other.post(`/api/guilds/${guild}/sections`, { data: { name: 'Mine' } })).status()).toBe(403);
  const all = await (await owner.get('/api/channels')).json();
  const general = all.find((c: any) => c.guild_id === guild && c.name === 'general').id;
  const lounge = all.find((c: any) => c.guild_id === guild && c.name === 'Lounge').id;
  expect((await owner.put(`/api/channels/${lounge}/archive`)).status()).toBe(204);
  expect((await owner.put(`/api/channels/${general}/archive`)).status()).toBe(400);
  expect((await owner.delete(`/api/channels/${general}`)).status()).toBe(400);

  // The name is free in the meantime, and then it cannot come back under the same one.
  const second = await create('plans', 'text');
  expect((await owner.delete(`/api/channels/${plans}/archive`)).status()).toBe(409);
  expect((await owner.delete(`/api/channels/${second}`)).status()).toBe(204);
  await ada.page.getByRole('region', { name: 'Archived' }).getByRole('button', { name: 'Archived' }).click();
  await change('plans', () => settings.getByRole('button', { name: 'Unarchive' }).click());
  await expect(channels).toHaveText(['plans']);
  await say(bob.page, `back ${id}`);
  await expect(message(ada.page, `back ${id}`)).toBeVisible();

  // New channels can go right into a section. Those without one are on top, text before voice.
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await window.getByLabel('Channel name').fill('Radio');
  await window.getByLabel('Kind of channel').selectOption('Voice');
  await window.getByLabel('Section of the new channel').selectOption('Projects');
  await window.getByRole('button', { name: 'Add channel' }).click();
  await expect(window).toBeHidden();
  await expect(ada.page.getByRole('heading', { name: 'Radio' })).toBeVisible();
  await expect(channels).toHaveText(['plans', 'Radio']);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/channels.png` });
  const lost = { guild_id: guild, name: 'x', kind: 'text', section_id: guild };
  expect((await owner.post('/api/channels', { data: lost })).status()).toBe(404);

  // Without its section, a channel is where it was at first.
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await window.getByRole('button', { name: 'Delete Projects' }).click();
  await expect(section).toHaveCount(0);
  await expect(bob.page.locator('.channels > ul:first-of-type > li > .channel .name')).toHaveText(['general', 'plans', 'Radio']);
  expect((await owner.patch(`/api/channels/${studio}`, { data: { section_id: guild } })).status()).toBe(404);
  // The browser reports the name that was taken.
  expect([...ada.errors, ...bob.errors].filter((e) => !e.includes('409'))).toEqual([]);
});

test('voice and video clips can be recorded and played', async ({ browser }) => {
  const { people } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const dialog = ada.page.getByRole('dialog', { name: 'Record a clip' });
  const record = ada.page.getByRole('button', { name: 'Record a clip' });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const shot = async (name: string) => {
    if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/clip-${name}.png` });
  };
  /** How long it is, and whether it really plays. */
  const plays = (player: ReturnType<Page['locator']>) =>
    player.evaluate(async (media: HTMLMediaElement) => {
      while (!Number.isFinite(media.duration) || media.currentTime > 0.1) await new Promise((r) => setTimeout(r, 50));
      const { duration } = media;
      media.muted = true;
      await media.play();
      await new Promise((done) => (media.onended = done));
      return duration;
    });

  await record.click();
  await shot('choice');
  await button('Voice').click();
  await expect(dialog.getByRole('timer')).toContainText('0:02');
  await shot('voice');
  await ada.page.keyboard.press('Escape');
  await button('Stop').click();
  await expect(dialog.getByLabel('Your clip')).toBeVisible();
  await shot('review');
  await button('Send').click();
  await expect(dialog).toHaveCount(0);
  const voice = bob.page.locator('article audio');
  await expect(voice).toHaveAccessibleName(/^Voice clip\.(mp4|webm)$/);
  const length = await plays(voice);
  expect(length).toBeGreaterThan(1.5);
  expect(length).toBeLessThan(6);

  // With text in the message already, the clip waits next to it. A bad take is recorded again.
  await ada.page.getByRole('textbox', { name: /^Message #/ }).fill(`look ${id}`);
  await record.click();
  await button('Video').click();
  const own = dialog.getByLabel('Your camera');
  await expect.poll(() => own.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  await shot('camera');
  for (const last of [false, true]) {
    await button('Start recording').click();
    await expect(dialog.getByRole('timer')).toContainText('0:01');
    await button('Stop').click();
    if (!last) await button('Record again').click();
  }
  await button('Add to message').click();
  await expect(dialog).toHaveCount(0);
  await expect(ada.page.getByRole('list', { name: 'Files to send' }).getByRole('listitem')).toHaveCount(1);
  await ada.page.getByRole('button', { name: 'Send' }).click();
  const video = bob.page.locator('article').filter({ hasText: `look ${id}` }).locator('video');
  expect(await plays(video)).toBeGreaterThan(0.5);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/clip-sent.png` });

  // The devices are off again, also after a recording that is thrown away.
  await ada.page.evaluate(() => {
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (wanted) => ((window as any).stream = await ask(wanted));
  });
  await record.click();
  await button('Video').click();
  await button('Start recording').click();
  const live = () =>
    ada.page.evaluate(() => (window as any).stream.getTracks().filter((t: any) => t.readyState === 'live').length);
  expect(await live()).toBe(2);
  await button('Discard').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(live).toBe(0);
  await expect(ada.page.getByRole('list', { name: 'Files to send' })).toHaveCount(0);

  // Without permission it says so, and the choice stays.
  await ada.page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
  });
  await record.click();
  await button('Voice').click();
  await expect(dialog.getByRole('alert')).toHaveText('The microphone is blocked for this site');
  await button('Cancel').click();
  await expect(dialog).toHaveCount(0);
  await ada.page.setViewportSize({ width: 360, height: 700 });
  if (process.env.SHOTS) await ada.page.waitForTimeout(500);
  await shot('phone');
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('guilds have emoji of their own', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const window = ada.page.getByRole('dialog', { name: 'Guild' });
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await window.getByLabel('Picture for a new emoji').setInputFiles(await picture(ada.page, 'Teal Flag.png', 600, 300));
  await expect(window.getByLabel('Name of the new emoji')).toHaveValue('teal_flag');
  await window.getByRole('button', { name: 'Add emoji' }).click();
  const added = window.getByRole('img', { name: ':teal_flag:' });
  await expect.poll(() => added.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(128);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/emoji-guild.png` });
  await window.getByRole('button', { name: 'Close' }).click();

  // In a message, with a suggestion while writing. Not in code, and not with another name.
  const box = ada.page.getByRole('textbox', { name: /^Message #/ });
  await box.pressSequentially('go :te');
  await expect(ada.page.getByRole('listbox', { name: 'Emoji' }).getByRole('option')).toHaveText([':teal_flag:']);
  await box.press('Enter');
  await expect(box).toHaveValue('go :teal_flag: ');
  await box.pressSequentially(`**:teal_flag::Teal_Flag:** \`:teal_flag:\` :nope: at 10:30:45 ${id}`);
  await box.press('Enter');
  const row = (who: Person) => who.page.locator('article').filter({ hasText: id }).last();
  await expect(row(bob).locator('.body img')).toHaveCount(3);
  await expect(row(bob).locator('.body')).toHaveText(`go  :teal_flag: :nope: at 10:30:45 ${id}`);

  // As a reaction.
  await row(bob).hover();
  await row(bob).getByRole('button', { name: 'Add reaction' }).click();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/emoji.png` });
  await row(bob).getByRole('group', { name: 'Reactions' }).getByRole('button', { name: ':teal_flag:' }).click();
  await row(ada).getByRole('button', { name: ':teal_flag: 1' }).click();
  await expect(row(bob).getByRole('button', { name: ':teal_flag: 2' }).getByRole('img')).toBeVisible();

  // Someone from outside sees them in a direct message, and can join a reaction.
  const eve = await newUser(browser, 'eve');
  await openChat(ada.page, eve.name);
  await expect(ada.page.getByRole('heading', { name: eve.name })).toBeVisible();
  await say(ada.page, `hi :teal_flag: ${id}`);
  // Only then is there a conversation to open.
  await expect(eve.page.getByRole('button', { name: 'Direct messages' })).toContainText('1');
  await eve.page.getByRole('button', { name: 'Direct messages' }).click();
  await expect(row(eve).locator('.body img')).toHaveCount(1);
  await ada.page.getByRole('button', { name, exact: true }).click();
  const guilds = await (await ada.context.request.get('/api/guilds')).json();
  const [flag] = guilds.find((g: any) => g.id === guild).emoji;
  const reaction = encodeURIComponent(`teal_flag:${flag.id}`);
  const chat = (await (await eve.context.request.get('/api/channels')).json()).find((c: any) => c.kind === 'direct');
  const { messages: [direct] } = await (await eve.context.request.get(`/api/channels/${chat.id}/messages`)).json();
  const react = (who: Person) => who.context.request.put(`/api/messages/${direct.id}/reactions/${reaction}`);
  expect((await react(eve)).status()).toBe(404);
  expect((await react(ada)).status()).toBe(204);
  expect((await react(eve)).status()).toBe(204);

  // Only those who may can change them, and only pictures get in.
  const add = async (who: Person, emoji: string, data: Buffer) =>
    (await who.context.request.post(`/api/guilds/${guild}/emoji?name=${emoji}`, { data })).status();
  const png = (await picture(ada.page, 'x.png', 8, 8)).buffer;
  expect(await add(bob, 'mine', png)).toBe(403);
  expect(await add(eve, 'mine', png)).toBe(404);
  expect(await add(ada, 'TEAL_flag', png)).toBe(409);
  expect(await add(ada, 'a.b', png)).toBe(400);
  expect(await add(ada, 'svg', Buffer.from('<svg/>'))).toBe(400);
  expect(await add(ada, 'big', Buffer.concat([png, Buffer.alloc(300_000)]))).toBe(413);
  await ada.context.request.patch(`/api/guilds/${guild}`, { data: { everyone: ['write', 'manage_emoji'] } });
  expect(await add(bob, 'mine', png)).toBe(201);

  // Deleted, the names stay, and the reaction can be taken back.
  await bob.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await bob.page.getByRole('button', { name: 'Delete :teal_flag:' }).click();
  await expect(bob.page.getByRole('dialog', { name: 'Guild' }).locator('.emoji-list li')).toHaveText([':mine:']);
  expect((await ada.context.request.get(`/api/emoji/${flag.id}`)).status()).toBe(404);
  await bob.page.getByRole('dialog', { name: 'Guild' }).getByRole('button', { name: 'Close' }).click();
  await row(bob).getByRole('button', { name: ':teal_flag: 2' }).click();
  await expect(row(ada).getByRole('button', { name: ':teal_flag: 1' })).toBeVisible();
  expect((await react(ada)).status()).toBe(204);
  expect([...ada.errors, ...bob.errors, ...eve.errors].filter((e) => !e.includes('/api/emoji/'))).toEqual([]);
});

test('spoilers stay hidden until someone wants to see them, and code has colours', async ({ browser }) => {
  const { people } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const box = ada.page.getByRole('textbox', { name: /^Message #/ });
  await ada.page.getByLabel('Attach files').first().locator('+ input').setInputFiles(await picture(ada.page, 'end.png', 80, 40));
  await ada.page.getByRole('button', { name: 'Spoiler: end.png' }).click();
  await box.fill(`${id} the ||**butler** did|| it`);
  await box.press('Enter');
  const row = (who: Person) => who.page.locator('article').filter({ hasText: id }).last();
  const spoilers = row(bob).getByRole('button', { name: 'Spoiler' });
  await expect(spoilers).toHaveCount(2);
  await expect(row(bob).getByText('butler')).toBeHidden();
  await expect(row(bob).getByRole('img')).toHaveCount(0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/spoiler.png` });
  await spoilers.first().click();
  await expect(row(bob).locator('strong', { hasText: 'butler' })).toBeVisible();
  await spoilers.press('Enter');
  await expect(row(bob).getByRole('img', { name: 'end.png' })).toBeVisible();

  // Lists of messages do not give it away.
  await bob.page.keyboard.press('Control+k');
  await bob.page.getByRole('searchbox', { name: 'Search messages' }).fill(`${id} butler`);
  await expect(bob.page.getByRole('dialog', { name: 'Search' }).getByRole('listitem')).toContainText('the [spoiler] it');
  await bob.page.keyboard.press('Escape');

  await box.fill(`\`\`\`python\nif a || b || c: return "${id}2"\n\`\`\`\n\`\`\`\nif plain ${id}\n\`\`\``);
  await box.press('Enter');
  const code = bob.page.locator('article').filter({ hasText: `${id}2` }).last().locator('pre');
  await expect(code.first().locator('.hljs-keyword').first()).toHaveText('if');
  await expect(code.first()).toHaveText(`if a || b || c: return "${id}2"`);
  await expect(code.last()).toHaveText(`if plain ${id}`);
  await expect(code.last().locator('span')).toHaveCount(0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/code.png` });
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('a search can be limited to a person, days, places and kinds of messages', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const made = await ada.context.request.post('/api/channels', { data: { guild_id: guild, name: 'news', kind: 'text' } });
  const news = (await made.json()).id;
  await ada.context.request.post(`/api/channels/${news}/messages`, { data: { body: `elsewhere ${id}` } });
  await say(ada.page, `from ada ${id} http://localhost/x`);
  await say(bob.page, `from bob ${id}`);
  await ada.page.getByLabel('Attach files').first().locator('+ input').setInputFiles(await picture(ada.page, 'cat.png', 8, 8));
  await say(ada.page, `cat ${id}`);
  await expect(message(bob.page, `cat ${id}`)).toBeVisible();

  await bob.page.getByRole('button', { name: 'Search' }).click();
  const dialog = bob.page.getByRole('dialog', { name: 'Search' });
  const results = dialog.getByRole('listitem');
  await dialog.getByRole('button', { name: 'Filters' }).click();
  // Without any words.
  await dialog.getByLabel('From').selectOption(ada.name);
  await expect(results).toHaveCount(3);
  await dialog.getByLabel('With').selectOption('Links');
  await expect(results).toHaveCount(1);
  await expect(results).toContainText('from ada');
  await dialog.getByLabel('With').selectOption('Pictures');
  await expect(results).toContainText('cat.png');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/filters.png` });
  await dialog.getByRole('button', { name: 'Clear filters' }).click();
  await expect(results).toHaveCount(0);
  await dialog.getByRole('searchbox').fill(id);
  await expect(results).toHaveCount(4);
  await dialog.getByLabel('Where').selectOption('news');
  await expect(results).toHaveCount(1);
  await dialog.getByLabel('Where').selectOption('Everywhere');
  const day = (away: number) => {
    const at = new Date();
    at.setDate(at.getDate() + away);
    return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
  };
  await dialog.getByLabel('Last day').fill(day(-1));
  await expect(dialog).toContainText('Nothing found');
  await dialog.getByLabel('Last day').fill(day(1));
  await dialog.getByLabel('First day').fill(day(-1));
  await expect(results).toHaveCount(4);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('people can vote in polls', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  await ada.page.getByRole('button', { name: 'Poll' }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Poll' });
  await dialog.getByLabel('Question').fill(`Where to eat ${id}?`);
  await dialog.getByLabel('Answer 1').fill('Pizza');
  await dialog.getByRole('button', { name: 'Start poll' }).click();
  await expect(ada.page.getByRole('alert')).toHaveText('A poll needs 2 to 10 answers');
  await dialog.getByLabel('Answer 2').fill('Kebap');
  await dialog.getByLabel('Answer 3').fill('Sushi');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/poll-new.png` });
  await dialog.getByRole('button', { name: 'Start poll' }).click();
  await expect(dialog).toBeHidden();

  const poll = (who: Person) => message(who.page, `Where to eat ${id}?`).getByRole('group', { name: 'Poll' });
  const answer = (who: Person, name: string) => poll(who).getByRole('button', { name });
  await answer(bob, 'Pizza: 0 votes').click();
  await answer(ada, 'Pizza: 1 vote').click();
  await expect(answer(bob, 'Pizza: 2 votes')).toHaveAttribute('aria-pressed', 'true');
  // One vote each: another answer replaces it, and the same one takes it back.
  await answer(bob, 'Kebap').click();
  await expect(answer(ada, 'Pizza: 1 vote')).toBeVisible();
  await expect(answer(ada, 'Kebap: 1 vote')).toHaveAttribute('aria-pressed', 'false');
  await answer(ada, 'Pizza').click();
  await expect(answer(bob, 'Pizza: 0 votes')).toBeVisible();
  await poll(ada).getByRole('button', { name: 'Show names' }).click();
  await expect(poll(ada)).toContainText(bob.name);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/poll.png` });

  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  const { messages } = await (await ada.context.request.get(`/api/channels/${channel}/messages`)).json();
  const { id: pollId } = messages.at(-1);
  const vote = async (who: Person, choices: number[], message = pollId) =>
    (await who.context.request.put(`/api/messages/${message}/vote`, { data: { choices } })).status();
  expect(await vote(bob, [0, 1])).toBe(400);
  expect(await vote(bob, [3])).toBe(404);
  const eve = await newUser(browser, 'eve');
  expect(await vote(eve, [0])).toBe(404);

  // Whoever started it can end it, and cannot change the question.
  expect((await bob.context.request.put(`/api/messages/${pollId}/poll/end`)).status()).toBe(403);
  const edit = await ada.context.request.patch(`/api/messages/${pollId}`, { data: { body: 'Else?' } });
  expect(edit.status()).toBe(400);
  await expect(poll(bob).getByRole('button', { name: 'End poll' })).toHaveCount(0);
  await poll(ada).getByRole('button', { name: 'End poll' }).click();
  await expect(poll(bob)).toContainText('Ended');
  await expect(answer(bob, 'Pizza')).toBeDisabled();
  expect(await vote(bob, [0])).toBe(403);

  // Several answers, an end by itself, and votes at the same moment.
  const data = { body: `Days ${id}`, poll: { options: ['Mo', 'Tu', 'We'], multiple: true, closes_at: Date.now() + 6000 } };
  const second = await (await ada.context.request.post(`/api/channels/${channel}/messages`, { data })).json();
  const votes = [vote(ada, [0, 2], second.id), vote(bob, [2, 1, 1], second.id)];
  expect(await Promise.all(votes)).toEqual([204, 204]);
  const days = message(bob.page, `Days ${id}`);
  await expect(days.getByRole('button', { name: 'We: 2 votes' })).toBeVisible();
  await expect(days).toContainText('2 people voted');
  await expect(days).toContainText('Ended');
  expect(await vote(bob, [0], second.id)).toBe(403);
  // The answer to the poll with too few answers.
  expect([...ada.errors, ...bob.errors].filter((e) => !e.includes('400 (Bad Request)'))).toEqual([]);
});

test('on a computer, reactions grow out of their button and shrink back into it', async ({ browser }) => {
  const ada = await newUser(browser, 'Ada');
  const { page, errors } = ada;
  await createGuild(ada, `Grow ${unique()}`);
  const box = page.getByRole('textbox', { name: /^Message #/ });
  for (const text of ['first', 'last']) {
    for (let i = 0; i < (text === 'last' ? 14 : 1); i++) {
      await box.fill(text === 'last' && i < 13 ? `between ${i}` : text);
      await box.press('Enter');
      await expect(box).toHaveValue('');
    }
  }
  const picker = page.getByRole('group', { name: 'Reactions' });
  for (const text of ['last', 'first']) {
    const own = page.locator('article').filter({ has: page.getByText(text, { exact: true }) }).locator('.message-own');
    await own.hover();
    const button = own.getByRole('button', { name: 'Add reaction' });
    const around = (await button.boundingBox())!;
    const middle = [around.x + around.width / 2, around.y + around.height / 2];
    /** How wide it is in every frame, and how far its corners are from the button in the smallest. */
    const watch = async (action: () => Promise<void>) => {
      const found = page.evaluate(async () => {
        const all: { x: number; y: number; width: number; height: number }[] = [];
        for (let i = 0; i < 40; i++) {
          await new Promise(requestAnimationFrame);
          const rect = document.querySelector('.popup-box')?.getBoundingClientRect();
          if (rect) all.push(rect.toJSON());
        }
        return all;
      });
      await action();
      return found;
    };
    const near = (r: { x: number; y: number; width: number; height: number }, share: number) => {
      // All of it is on a line between the button and where it ends up.
      expect(Math.abs(r.x + r.width / 2 - middle[0]!)).toBeLessThan(360 * share + 2);
      expect(Math.abs(r.y + r.height / 2 - middle[1]!)).toBeLessThan(200 * share + 2);
    };
    const growing = await watch(() => button.click());
    const full = growing.at(-1)!;
    expect(growing[0]!.width).toBeLessThan(full.width);
    near(growing[0]!, growing[0]!.width / full.width);
    await expect(picker).toBeInViewport({ ratio: 1 });
    // Nothing of it is cut off where messages scroll.
    const list = (await page.locator('.messages').first().boundingBox())!;
    expect(full.y).toBeGreaterThanOrEqual(list.y);
    expect(full.y + full.height).toBeLessThanOrEqual(list.y + list.height);
    expect(full.x + full.width).toBeLessThanOrEqual(list.x + list.width);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/grow-${text}.png` });

    const shrinking = await watch(() => page.keyboard.press('Escape'));
    near(shrinking.at(-1)!, shrinking.at(-1)!.width / full.width);
    await expect(picker).toHaveCount(0);

    await own.hover();
    await button.click();
    await box.click();
    await expect(picker).toHaveCount(0);
    await own.hover();
    await button.click();
    await picker.getByRole('button', { name: '🎉' }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole('button', { name: '🎉 1' })).toHaveCount(text === 'last' ? 1 : 2);
  }
  expect(errors).toEqual([]);
});

test('votes and reactions at the same moment all reach everyone', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  // Whether they meet is up to chance, so there are many of them.
  const count = 30;
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const data = { body: `Poll ${n}`, poll: { options: ['Yes', 'No'], multiple: false, closes_at: null } };
    const made = await ada.context.request.post(`/api/channels/${channel}/messages`, { data });
    ids.push((await made.json()).id);
  }
  await expect(bob.page.getByRole('group', { name: 'Poll' })).toHaveCount(count);
  for (const id of ids) {
    const both = [ada, bob].flatMap(({ context }) => [
      context.request.put(`/api/messages/${id}/vote`, { data: { choices: [0] } }),
      context.request.put(`/api/messages/${id}/reactions/${encodeURIComponent('👍')}`),
    ]);
    expect((await Promise.all(both)).map((r) => r.status())).toEqual([204, 204, 204, 204]);
  }
  for (const { page } of [ada, bob]) {
    await expect(page.getByRole('button', { name: 'Yes: 2 votes' })).toHaveCount(count);
    await expect(page.locator('.reactions button', { hasText: '👍' }).filter({ hasText: '2' })).toHaveCount(count);
  }
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('replies at the same moment are all counted for everyone', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  const post = async (who: Person, body: string, parent_id?: string): Promise<string> => {
    const made = await who.context.request.post(`/api/channels/${channel}/messages`, { data: { body, parent_id } });
    expect(made.status()).toBe(201);
    return (await made.json()).id;
  };
  // Whether they meet is up to chance, so there are many of them.
  const count = 30;
  const ids: string[] = [];
  for (let n = 0; n < count; n++) ids.push(await post(ada, `Question ${n}`));
  await expect(bob.page.getByText(`Question ${count - 1}`, { exact: true })).toBeVisible();

  const replies: [string, string][] = [];
  for (const id of ids) replies.push(await Promise.all([post(ada, 'One', id), post(bob, 'Two', id)]));
  for (const { page } of [ada, bob]) {
    await expect(page.getByRole('button', { name: '2 replies', exact: true })).toHaveCount(count);
  }
  for (const [one, two] of replies) {
    const both = [ada.context.request.delete(`/api/messages/${one}`), bob.context.request.delete(`/api/messages/${two}`)];
    expect((await Promise.all(both)).map((r) => r.status())).toEqual([204, 204]);
  }
  for (const { page } of [ada, bob]) {
    await expect(page.getByRole('button', { name: /^\d+ repl/ })).toHaveCount(0);
  }
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('stickers of the guild and GIFs can be sent', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const window = ada.page.getByRole('dialog', { name: 'Guild' });
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await window.getByLabel('Picture for a new sticker').setInputFiles(await picture(ada.page, 'Big Hug.png', 900, 600));
  await expect(window.getByLabel('Name of the new sticker')).toHaveValue('big_hug');
  await window.getByRole('button', { name: 'Add sticker' }).click();
  await expect(window.getByRole('button', { name: 'Delete big_hug' })).toBeVisible();
  await window.getByRole('button', { name: 'Close' }).click();

  const box = bob.page.getByRole('textbox', { name: /^Message #/ });
  await box.fill('not sent yet');
  const picker = bob.page.getByRole('dialog', { name: 'Stickers and GIFs' });
  await bob.page.getByRole('button', { name: 'Stickers and GIFs' }).click();
  await picker.getByRole('button', { name: 'big_hug' }).click();
  await expect(picker).toBeHidden();
  await expect(box).toHaveValue('not sent yet');
  const sticker = ada.page.getByRole('img', { name: 'Sticker: big_hug' });
  await expect.poll(() => sticker.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(320);

  // The app asks KLIPY itself, which these answers stand in for.
  const url = 'https://static.klipy.com/ii/cat/md.webp';
  const size = { url, width: 200, height: 100, size: 100 };
  const asked: URL[] = [];
  const png = (await picture(ada.page, 'x.png', 200, 100)).buffer;
  for (const who of [ada, bob]) {
    await who.context.route('https://*.klipy.com/**', (route) => {
      const address = new URL(route.request().url());
      if (address.hostname !== 'api.klipy.com') return route.fulfill({ body: png, contentType: 'image/png' });
      asked.push(address);
      const items = [{ type: 'ad', content: '<b>' }, { title: 'Cat dance', file: { sm: { webp: size }, md: { webp: size } } }];
      const json = { result: true, data: { data: items, current_page: 1, per_page: 24, has_next: false } };
      return route.fulfill({ json, headers: { 'Access-Control-Allow-Origin': '*' } });
    });
  }
  await bob.page.getByRole('button', { name: 'Stickers and GIFs' }).click();
  await picker.getByRole('button', { name: 'GIFs', exact: true }).click();
  await picker.getByRole('searchbox', { name: 'Search GIFs' }).fill('cat');
  await expect.poll(() => asked.at(-1)?.searchParams.get('q')).toBe('cat');
  expect(asked.at(-1)!.pathname).toBe('/api/v1/test-key/gifs/search');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/gifs.png` });
  await picker.getByRole('button', { name: 'Cat dance' }).click();
  await expect(picker).toBeHidden();
  const gif = ada.page.getByRole('img', { name: 'GIF: Cat dance' });
  await expect.poll(() => gif.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(200);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/sticker.png` });

  // Only pictures from there, and only stickers of this guild.
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  const post = async (data: object) =>
    (await bob.context.request.post(`/api/channels/${channel}/messages`, { data: { body: '', ...data } })).status();
  expect(await post({ gif: { ...size, title: 'x', url: 'https://evil.example/a.gif' } })).toBe(400);
  expect(await post({ sticker: guild })).toBe(404);
  const add = `/api/guilds/${guild}/stickers?name=mine`;
  expect((await bob.context.request.post(add, { data: png })).status()).toBe(403);

  // Forwarded, they stay what they are.
  const row = ada.page.locator('article').filter({ has: sticker });
  await row.locator('.message-own').hover();
  await row.getByRole('button', { name: 'More', exact: true }).click();
  await ada.page.locator('.menu-list').getByRole('button', { name: 'Forward' }).click();
  const forward = ada.page.getByRole('dialog', { name: 'Forward message' });
  await forward.getByLabel(bob.name).check();
  await forward.getByRole('button', { name: 'Forward', exact: true }).click();
  await openChat(bob.page, ada.name);
  await expect(bob.page.getByRole('figure').getByRole('img', { name: 'Sticker: big_hug' })).toBeVisible();
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('events are planned, and people who are coming are reminded', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const dialog = (who: Person) => who.page.getByRole('dialog', { name: 'Events' });
  const event = (who: Person) => dialog(who).getByRole('listitem', { name: `Movie ${id}` });
  await ada.page.getByRole('button', { name: 'Events: 0' }).click();
  await dialog(ada).getByRole('button', { name: 'New event' }).click();
  await dialog(ada).getByLabel('Title').fill(`Movie ${id}`);
  await dialog(ada).getByLabel('Where').selectOption('Lounge');
  await dialog(ada).getByLabel('Description').fill('Bring\npopcorn');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/event-new.png` });
  await dialog(ada).getByRole('button', { name: 'Plan event' }).click();
  await expect(event(ada)).toContainText('popcorn');

  await bob.page.getByRole('button', { name: 'Events: 1' }).click();
  await expect(event(bob)).toContainText('tomorrow at');
  await event(bob).getByRole('button', { name: 'I’m coming' }).click();
  await expect(event(ada)).toContainText(`Coming: ${bob.name}`);
  await expect(event(bob).getByLabel('Reminder')).toHaveValue('15');
  await event(bob).getByLabel('Reminder').selectOption('Remind me at the start');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/events.png` });
  await expect(event(bob).getByRole('button', { name: 'Change' })).toHaveCount(0);

  // It is moved, and the reminder with it.
  const [stored] = await (await bob.context.request.get('/api/events')).json();
  expect(stored.remind).toBe(0);
  const change = (who: Person, data: object) =>
    who.context.request.put(`/api/events/${stored.id}`, { data: { ...stored, ...data } });
  expect((await change(bob, {})).status()).toBe(403);
  expect((await change(ada, { ends_at: stored.starts_at - 1 })).status()).toBe(400);
  expect((await change(ada, { starts_at: Date.now() + 7000 })).status()).toBe(204);
  await expect(bob.page.getByRole('alert')).toHaveText(`Movie ${id} has a new time`);
  await expect(bob.page.getByRole('alert')).toHaveText(`Movie ${id} starts now`, { timeout: 20_000 });
  await expect(ada.page.getByRole('alert')).toHaveCount(0);

  // Those who do not see the channel do not see the event.
  const rule = [{ permission: 'view', everyone: false, group_ids: [], admins: true }];
  expect((await ada.context.request.put(`/api/channels/${stored.channel_id}/rules`, { data: rule })).status()).toBe(204);
  await expect(event(bob)).toHaveCount(0);
  expect((await bob.context.request.put(`/api/events/${stored.id}/going`, { data: {} })).status()).toBe(404);
  await expect(event(ada)).toBeVisible();
  expect((await ada.context.request.put(`/api/channels/${stored.channel_id}/rules`, { data: [] })).status()).toBe(204);
  await expect(event(bob)).toBeVisible();

  // Without the channel, its name is left as the place.
  expect((await ada.context.request.delete(`/api/channels/${stored.channel_id}`)).status()).toBe(204);
  await expect(event(bob)).toContainText('Lounge');
  expect((await (await bob.context.request.get('/api/events')).json())[0].place).toBe('Lounge');
  await event(ada).getByRole('button', { name: 'Cancel event' }).click();
  await expect(bob.page.getByRole('alert')).toHaveText(`Movie ${id} was cancelled`);
  await expect(event(bob)).toHaveCount(0);

  const eve = await newUser(browser, 'eve');
  const plan = (who: Person, data: object) => who.context.request.post(`/api/guilds/${guild}/events`, { data });
  const usual = { title: 'x', starts_at: Date.now() + 60_000 };
  expect((await plan(eve, usual)).status()).toBe(404);
  expect((await plan(bob, { ...usual, starts_at: Date.now() - 3 * 60 * 60 * 1000 })).status()).toBe(400);
  expect((await plan(bob, { ...usual, title: ' ' })).status()).toBe(400);
  await ada.context.request.patch(`/api/guilds/${guild}`, { data: { everyone: [] } });
  expect((await plan(bob, usual)).status()).toBe(403);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('a forum has posts with a title, and the talk is below each of them', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const window = ada.page.getByRole('dialog', { name: 'Guild' });
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  await window.getByLabel('Channel name').fill('ideas');
  await window.getByLabel('Kind of channel').selectOption('Forum');
  await window.getByRole('button', { name: 'Add channel' }).click();
  await expect(ada.page.getByRole('heading', { name: 'ideas' })).toBeVisible();

  const write = async (who: Person, title: string, text: string) => {
    await who.page.getByRole('button', { name: 'New post' }).click();
    await who.page.getByLabel('Title').fill(title);
    const box = who.page.getByRole('textbox', { name: 'What is it about?' });
    await box.fill(text);
    await box.press('Enter');
    await expect(who.page.getByRole('heading', { name: title })).toBeVisible();
    await who.page.getByRole('button', { name: 'All posts' }).click();
  };
  await write(ada, `First ${id}`, `**bold** idea ${id}`);
  await write(ada, `Second ${id}`, '');
  await bob.page.getByRole('button', { name: 'ideas' }).click();
  const posts = (who: Person) => who.page.getByRole('list', { name: 'Posts' }).getByRole('listitem');
  await expect(posts(bob)).toHaveCount(2);
  await expect(posts(bob).first()).toContainText(`Second ${id}`);
  await expect(posts(bob).last()).toContainText(`bold idea ${id}`);

  // A reply moves the post to the top, for those who look at the list.
  await posts(bob).last().getByRole('button').click();
  const box = bob.page.getByRole('textbox', { name: `Reply to First ${id}` });
  await box.fill(`good one ${id}`);
  await box.press('Enter');
  await expect(message(bob.page, `good one ${id}`)).toBeVisible();
  await expect(posts(ada).first()).toContainText('1 reply');
  await expect(posts(ada).first()).toContainText(`First ${id}`);
  await posts(ada).first().getByRole('button').click();
  const answered = message(ada.page, `good one ${id}`).locator('.message-own').first();
  await answered.hover();
  await answered.getByRole('button', { name: 'Reply' }).click();
  await ada.page.getByRole('textbox', { name: `Reply to ${bob.name}` }).fill(`thanks ${id}`);
  await ada.page.keyboard.press('Enter');
  await expect(message(bob.page, `good one ${id}`)).toContainText(`thanks ${id}`);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/post.png` });
  await bob.page.getByRole('button', { name: 'All posts' }).click();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/forum.png` });

  // The author can change the title.
  const own = ada.page.locator('.message-own').first();
  await own.hover();
  await own.getByRole('button', { name: 'More', exact: true }).click();
  await ada.page.locator('.menu-list').getByRole('button', { name: 'Edit' }).click();
  await ada.page.getByLabel('Title').fill(`Best ${id}`);
  await ada.page.getByRole('button', { name: 'Save' }).click();
  await expect(ada.page.getByRole('heading', { name: `Best ${id}` })).toBeVisible();
  await expect(posts(bob).first()).toContainText(`Best ${id}`);

  // Found by its title from elsewhere. A reply opens inside its post.
  await bob.page.getByRole('button', { name: 'general' }).click();
  const search = bob.page.getByRole('dialog', { name: 'Search' });
  await bob.page.getByRole('button', { name: 'Search' }).click();
  await search.getByRole('searchbox').fill(`best ${id}`);
  await expect(search.getByRole('listitem')).toHaveCount(1);
  await search.getByRole('searchbox').fill(`thanks ${id}`);
  await search.getByRole('listitem').getByRole('button').click();
  await expect(bob.page.getByRole('heading', { name: `Best ${id}` })).toBeVisible();
  await expect(message(bob.page, `thanks ${id}`)).toBeInViewport();

  // The connection drops: the post stays open and shows what was missed.
  let offline = false;
  let drop = async () => {};
  await bob.page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (offline) return void ws.close();
    ws.connectToServer();
    drop = () => ws.close();
  });
  await bob.page.reload();
  await posts(bob).filter({ hasText: `Best ${id}` }).getByRole('button').click();
  await expect(message(bob.page, `thanks ${id}`)).toBeVisible();
  offline = true;
  await drop();
  await expect(bob.page.getByText('Reconnecting…')).toBeVisible();
  const forum = (await (await ada.context.request.get('/api/channels')).json()).find((c: any) => c.kind === 'forum').id;
  const list = async (query = '') => (await (await ada.context.request.get(`/api/channels/${forum}/posts${query}`)).json());
  const [best, second] = (await list()).messages;
  const url = `/api/channels/${forum}/messages`;
  await ada.context.request.post(url, { data: { body: `missed ${id}`, parent_id: best.id } });
  offline = false;
  await expect(message(bob.page, `missed ${id}`)).toBeVisible({ timeout: 30_000 });

  // Older posts come in portions. One of them that gets a reply comes back to the top.
  expect((await ada.context.request.post(url, { data: { body: 'no title' } })).status()).toBe(400);
  for (let i = 0; i < 50; i++) await ada.context.request.post(url, { data: { title: `many ${i}`, body: '' } });
  expect((await list()).messages.map((m: any) => m.title)).not.toContain(`Second ${id}`);
  await bob.page.reload();
  await expect(posts(bob)).toHaveCount(50);
  await ada.context.request.post(url, { data: { body: 'again', parent_id: second.id } });
  await expect(posts(bob).first()).toContainText(`Second ${id}`);
  await bob.page.getByRole('button', { name: 'Load older posts' }).click();
  await expect(posts(bob)).toHaveCount(52);
  await expect(posts(bob).last()).toContainText(`Best ${id}`);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('the inbox lists what is unread everywhere, and all mentions', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const make = async (channel: string) => {
    const data = { guild_id: guild, name: channel, kind: 'text' };
    return (await (await ada.context.request.post('/api/channels', { data })).json()).id as string;
  };
  const [news, quiet] = [await make('news'), await make('quiet')];
  const post = async (channel: string, body: string, parent_id?: string) =>
    (await (await ada.context.request.post(`/api/channels/${channel}/messages`, { data: { body, parent_id } })).json()).id;
  const general = await textIn(ada, guild);
  await bob.context.request.put(`/api/channels/${quiet}/notifications`, { data: { level: 'none' } });

  const inbox = bob.page.getByRole('button', { name: 'Inbox', exact: true });
  await inbox.click();
  await expect(bob.page.getByText('You have read everything.')).toBeVisible();
  await post(news, `plain ${id}`);
  await post(quiet, `unheard ${id}`);
  const section = (channel: string) => bob.page.getByRole('region', { name: `#${channel} · ${name}` });
  await expect(section('news')).toContainText(`plain ${id}`);

  // The channel behind the inbox is not on screen, so what comes there is unread as well.
  const mention = await post(general, `hey @${bob.name} ${id}`);
  await expect(section('general')).toContainText(`hey @${bob.name} ${id}`);
  await expect(bob.page.getByRole('region').first()).toContainText('general');
  const total = bob.page.locator('.total');
  await expect(total).toHaveText('2 unread');
  await expect(inbox.locator('.news')).toHaveText('2');
  await expect(section('quiet')).toHaveCount(0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/inbox.png` });

  // Changes show up, and what is deleted goes away.
  await ada.context.request.patch(`/api/messages/${mention}`, { data: { body: `hello @${bob.name} ${id}` } });
  await expect(section('general')).toContainText(`hello @${bob.name} ${id}`);
  const gone = await post(news, `mistake ${id}`);
  await expect(section('news')).toContainText(`mistake ${id}`);
  await ada.context.request.delete(`/api/messages/${gone}`);
  await expect(section('news')).not.toContainText(`mistake ${id}`);
  await expect(total).toHaveText('2 unread');
  // The server counts the same.
  const listed = await (await bob.context.request.get('/api/channels')).json();
  expect(listed.find((c: any) => c.id === news)).toMatchObject({ unread: true, news: 1, pings: 0 });

  // Reading one of them, without going there and by going there.
  await bob.page.getByRole('button', { name: `Mark #news · ${name} as read` }).click();
  await expect(section('news')).toHaveCount(0);
  await expect(section('general')).toBeVisible();
  const unread = async () => (await (await bob.context.request.get('/api/unread')).json()).map((u: any) => u.channel_id);
  await expect.poll(unread).toEqual([general]);
  await section('general').getByRole('listitem').getByRole('button').click();
  await expect(message(bob.page, `hello @${bob.name} ${id}`)).toBeInViewport();
  await expect.poll(unread).toEqual([]);

  // Mentions stay after they were read.
  const own = await (
    await bob.context.request.post(`/api/channels/${news}/messages`, { data: { body: `question ${id}` } })
  ).json();
  await post(news, `answer ${id}`, own.id);
  await inbox.click();
  await expect(section('news')).toContainText(`answer ${id}`);
  await bob.page.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(bob.page.getByText('You have read everything.')).toBeVisible();
  await bob.page.getByRole('button', { name: 'Mentions' }).click();
  const found = bob.page.locator('.inbox').getByRole('listitem');
  await expect(found).toHaveCount(2);
  await expect(found.first()).toContainText(`answer ${id}`);
  await expect(found.last()).toContainText(`hello @${bob.name}`);
  await post(news, `@everyone look ${id}`);
  await expect(found.first()).toContainText(`look ${id}`);
  await expect(found).toHaveCount(3);

  // The open guild leads back to its channel.
  await bob.page.getByRole('button', { name, exact: true }).click();
  await expect(bob.page.getByRole('heading', { name: 'general' })).toBeVisible();

  // Nobody else gets to see any of it.
  const eve = await newUser(browser, 'eve');
  for (const list of ['unread', 'mentions']) {
    expect(await (await eve.context.request.get(`/api/${list}`)).text()).not.toContain(id);
  }
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('typing the name of a channel or person leads there', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const { page } = ada;
  for (const name of ['Işık odası', 'garden', 'old garden']) {
    await ada.context.request.post('/api/channels', { data: { guild_id: guild, name, kind: 'text' } });
  }
  const dialog = page.getByRole('dialog', { name: 'Jump to' });
  const input = dialog.getByRole('combobox');
  const places = dialog.getByRole('option');
  await page.keyboard.press('Control+j');
  await expect(input).toBeFocused();
  await input.fill('ISIK');
  await expect(places).toHaveCount(1);
  await input.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Işık odası' })).toBeVisible();

  await page.getByRole('button', { name: 'Jump to…' }).click();
  await expect(input).toHaveValue('');
  await input.fill('garden');
  await expect(places).toHaveText([/^garden/, /^old garden/]);
  await expect(places.first()).toHaveAttribute('aria-selected', 'true');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/jump.png` });
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(page.getByRole('heading', { name: 'old garden' })).toBeVisible();

  // The name of a guild narrows it down, and people do not need a conversation yet.
  await page.keyboard.press('Control+j');
  await input.fill('general open comms');
  await expect(places).toHaveCount(1);
  await input.fill('nowhere at all');
  await expect(dialog.getByText('No match')).toBeVisible();
  await input.fill(bob.name);
  await places.first().click();
  await expect(page.getByRole('heading', { name: bob.name })).toBeVisible();
  expect(ada.errors).toEqual([]);
});

test('posts have tags, and can be sorted', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const made = await ada.context.request.post('/api/channels', { data: { guild_id: guild, name: 'ideas', kind: 'forum' } });
  const forum = (await made.json()).id;
  await ada.page.getByRole('button', { name: 'ideas' }).click();
  await ada.page.getByRole('button', { name: 'Channel settings' }).click();
  const settings = ada.page.getByRole('dialog', { name: 'Channel settings' });
  for (const tag of ['Bug', 'Wish']) {
    await settings.getByLabel('New tag').fill(tag);
    await settings.getByRole('button', { name: 'Add tag' }).click();
    await expect(settings.getByLabel(`Name of ${tag}`)).toBeVisible();
  }
  await settings.getByLabel('New tag').fill('bug');
  await settings.getByRole('button', { name: 'Add tag' }).click();
  await expect(settings.getByRole('alert')).toHaveText('There is already a tag with that name');
  await settings.getByRole('button', { name: 'Close' }).click();

  await bob.page.getByRole('button', { name: 'ideas' }).click();
  await bob.page.getByRole('button', { name: 'New post' }).click();
  await bob.page.getByLabel('Title').fill('Broken door');
  const chosen = bob.page.getByRole('group', { name: 'Tags', exact: true });
  await chosen.getByRole('button', { name: 'Bug' }).click();
  await bob.page.getByRole('textbox', { name: 'What is it about?' }).fill('It squeaks');
  await bob.page.getByRole('button', { name: 'Send' }).click();
  await expect(bob.page.locator('.post-tags')).toContainText('Bug');
  const url = `/api/channels/${forum}/messages`;
  const post = async (data: object) => (await (await ada.context.request.post(url, { data })).json()).id;
  const garden = await post({ title: 'A garden', body: '' });
  await post({ title: 'A pool', body: '' });
  for (const body of ['yes', 'please']) await post({ body, parent_id: garden });
  await bob.page.getByRole('button', { name: 'All posts' }).click();

  const posts = bob.page.getByRole('list', { name: 'Posts' }).getByRole('listitem').locator('strong');
  const sort = bob.page.getByLabel('Sort by');
  await expect(posts).toHaveText(['A garden', 'A pool', 'Broken door']);
  await sort.selectOption('Newest post');
  await expect(posts).toHaveText(['A pool', 'A garden', 'Broken door']);
  await sort.selectOption('Most replies');
  await expect(posts).toHaveText(['A garden', 'A pool', 'Broken door']);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/forum-tags.png` });

  const only = bob.page.getByRole('group', { name: 'Only posts with' });
  await only.getByRole('button', { name: 'Wish' }).click();
  await expect(bob.page.getByText('No post has this tag.')).toBeVisible();
  // Whoever manages channels can tag the posts of others.
  await ada.page.getByRole('list', { name: 'Posts' }).getByRole('button', { name: /Broken door/ }).click();
  await ada.page.getByRole('button', { name: 'Change tags' }).click();
  await ada.page.getByRole('group', { name: 'Tags', exact: true }).getByRole('button', { name: 'Wish' }).click();
  await expect(ada.page.getByRole('button', { name: 'Wish', pressed: true })).toBeVisible();
  await only.getByRole('button', { name: 'Bug' }).click();
  await expect(posts).toHaveText(['Broken door']);

  // Others cannot, and tags have to exist.
  const tags = (who: Person, message: string, list: string[]) =>
    who.context.request.put(`/api/messages/${message}/tags`, { data: { tags: list } });
  expect((await tags(bob, garden, [])).status()).toBe(403);
  expect((await tags(ada, garden, [guild])).status()).toBe(404);
  const change = (who: Person, list: object[]) =>
    who.context.request.patch(`/api/channels/${forum}`, { data: { tags: list } });
  expect((await change(bob, [])).status()).toBe(403);
  expect((await change(ada, [{ id: guild, name: 'x' }])).status()).toBe(409);

  // A deleted tag is gone from everywhere, and the list shows everything again.
  await ada.page.getByRole('button', { name: 'Channel settings' }).click();
  await settings.getByRole('button', { name: 'Delete Bug' }).click();
  await expect(only.getByRole('button', { name: 'Bug' })).toHaveCount(0);
  await expect(posts).toHaveCount(3);

  // Pages follow each other in every order.
  for (let i = 0; i < 49; i++) await post({ title: `many ${i}`, body: '' });
  for (const [order, last] of [['active', 'Broken door'], ['new', 'Broken door'], ['replies', 'Broken door']] as const) {
    const page = async (query: string) =>
      (await (await bob.context.request.get(`/api/channels/${forum}/posts?sort=${order}${query}`)).json()).messages;
    const first = await page('');
    expect(first).toHaveLength(50);
    const end = first.at(-1);
    const next = await page(`&before=${order === 'active' ? end.active : end.id}&replies=${end.reply_count}`);
    expect(new Set([...first, ...next].map((m: any) => m.id)).size).toBe(52);
    expect(next.at(-1).title).toBe(last);
  }
  await bob.page.reload();
  await expect(sort).toHaveValue('replies');
  await expect(posts).toHaveCount(50);
  await bob.page.getByRole('button', { name: 'Load older posts' }).click();
  await expect(posts).toHaveCount(52);
  // The name that was there already.
  expect(ada.errors).toEqual([expect.stringContaining('409 (Conflict)')]);
  expect(bob.errors).toEqual([]);
});

test('events can repeat, and one time can be skipped', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const dialog = (who: Person) => who.page.getByRole('dialog', { name: 'Events' });
  const event = (who: Person) => dialog(who).getByRole('listitem', { name: 'Chess night' });
  await ada.page.getByRole('button', { name: 'Events: 0' }).click();
  await dialog(ada).getByRole('button', { name: 'New event' }).click();
  await dialog(ada).getByLabel('Title').fill('Chess night');
  await dialog(ada).getByLabel('Repeat').selectOption('Every week');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/event-repeat.png` });
  await dialog(ada).getByRole('button', { name: 'Plan event' }).click();
  await expect(event(ada)).toContainText('Every week');
  await bob.page.getByRole('button', { name: 'Events: 1' }).click();
  await event(bob).getByRole('button', { name: 'I’m coming' }).click();
  await expect(event(ada)).toContainText(`Coming: ${bob.name}`);
  await expect(event(bob).getByRole('button', { name: 'Skip once' })).toHaveCount(0);

  const stored = async () => (await (await bob.context.request.get('/api/events')).json())[0];
  const first = await stored();
  const day = 24 * 60 * 60 * 1000;
  await event(ada).getByRole('button', { name: 'Skip once' }).click();
  await expect(bob.page.getByRole('alert')).toHaveText('Chess night is skipped once');
  const second = await stored();
  // An hour more or less when the clocks change.
  expect(Math.abs(second.starts_at - first.starts_at - 7 * day)).toBeLessThanOrEqual(day / 24);
  expect(second.going).toEqual([await idOf(bob)]);
  expect(second.remind).toBe(15);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/events-repeat.png` });

  // When it is over it moves on by itself, with everyone who is coming.
  const put = (who: Person, data: object) =>
    who.context.request.put(`/api/events/${first.id}`, { data: { ...second, ...data } });
  const repeat = { every: 'week', zone: 'Europe/Istanbul', until: null };
  const starts_at = Date.now() - 60_000;
  expect((await put(ada, { starts_at, ends_at: Date.now() + 4000, repeat })).status()).toBe(204);
  await expect.poll(async () => (await stored())?.starts_at, { timeout: 20_000 }).toBe(starts_at + 7 * day);
  await expect(event(bob)).toContainText(`Coming: ${bob.name}`);

  // After the last day there is no next time.
  const last = { starts_at, ends_at: Date.now() + 60_000, repeat: { ...repeat, until: Date.now() + day } };
  expect((await put(ada, last)).status()).toBe(204);
  expect((await ada.context.request.post(`/api/events/${first.id}/skip`)).status()).toBe(400);
  expect((await bob.context.request.post(`/api/events/${first.id}/skip`)).status()).toBe(403);
  expect((await put(ada, { ...last, repeat: { ...repeat, zone: 'Nowhere' } })).status()).toBe(400);
  const long = { ...last, ends_at: starts_at + 2 * day, repeat: { ...repeat, every: 'day' } };
  expect((await put(ada, long)).status()).toBe(400);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('groups colour names, and people say something about themselves', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  await say(bob.page, 'hello there');
  const author = message(ada.page, 'hello there').getByRole('button', { name: bob.name, exact: true });
  const color = (of: Locator) => of.evaluate((el) => getComputedStyle(el).color);
  const usual = await color(author);

  const dialog = await openGuild(ada.page, name);
  await dialog.getByLabel('New group').fill('Captains');
  await dialog.getByRole('button', { name: 'Add group' }).click();
  await dialog.getByRole('group', { name: 'Members of Captains' }).getByLabel(bob.name).check();
  await dialog.getByRole('button', { name: 'Purple' }).click();
  await expect(dialog.getByRole('button', { name: 'Purple', pressed: true })).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/group-colour.png` });
  await expect.poll(() => color(author)).not.toBe(usual);
  const groups = async () => (await (await ada.context.request.get('/api/guilds')).json()).find((g: any) => g.id === guild).groups;
  const [group] = await groups();
  expect(group.color).toBe('purple');
  const paint = (who: Person, value: string) =>
    who.context.request.patch(`/api/guilds/${guild}/groups/${group.id}`, { data: { color: value } });
  expect((await paint(ada, 'url(x)')).status()).toBe(400);
  expect((await paint(bob, 'red')).status()).toBe(403);
  await dialog.getByRole('button', { name: 'Close' }).click();

  await bob.page.getByRole('button', { name: `Account: ${bob.name}` }).click();
  const account = bob.page.getByRole('dialog', { name: 'Account' });
  await account.getByLabel('About you').fill('I play chess.\nAsk me anything');
  await account.locator('.bio-choice').getByRole('button', { name: 'Save' }).click();
  await author.click();
  const card = ada.page.getByRole('dialog', { name: 'Profile' });
  await expect(card).toContainText('Ask me anything');
  await expect(card).toContainText('Captains');
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/person.png` });
  expect((await bob.context.request.put('/api/me/bio', { data: { text: 'x'.repeat(301) } })).status()).toBe(400);
  await card.getByRole('button', { name: 'Send message' }).click();
  await expect(card).toBeHidden();
  await expect(ada.page.getByRole('heading', { name: bob.name })).toBeVisible();
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('a theme is chosen for each device', async ({ browser }) => {
  const { page, name, errors } = await newUser(browser, 'ada');
  await page.getByRole('button', { name: `Account: ${name}` }).click();
  const account = page.getByRole('dialog', { name: 'Account' });
  await account.getByRole('button', { name: 'Theme' }).click();
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await account.getByText('Ocean').click();
  await expect.poll(background).toBe('rgb(15, 23, 38)');
  await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', 'rgb(15, 23, 38)');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/themes.png` });
  await page.reload();
  await expect(page.getByRole('button', { name: 'general' })).toBeVisible();
  expect(await background()).toBe('rgb(15, 23, 38)');
  await page.getByRole('button', { name: `Account: ${name}` }).click();
  await account.getByRole('button', { name: 'Theme' }).click();
  await expect(account.getByRole('radio', { name: 'Ocean' })).toBeChecked();
  await account.getByText('Like the system').click();
  await expect.poll(background).toBe('rgb(230, 230, 230)');
  await account.getByText('Brass').click();
  await expect.poll(background).toBe('rgb(219, 164, 28)');
  expect(errors).toEqual([]);
});

test('timeouts, blocking, slow mode and nicknames also hold for polls, events and forums', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const as = (who: Person) => who.context.request;
  const found = await (await as(ada).get('/api/channels')).json();
  const general = found.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  const forum = await (await as(ada).post('/api/channels', { data: { guild_id: guild, name: 'ideas', kind: 'forum' } })).json();
  const ids = new Map((await (await as(ada).get(`/api/guilds/${guild}/members`)).json()).map((m: any) => [m.name, m.id]));
  const poll = { options: ['Yes', 'No'], multiple: false, closes_at: null };
  const question = await (await as(ada).post(`/api/channels/${general}/messages`, { data: { body: 'Agreed?', poll } })).json();
  const vote = async (who: Person) => (await as(who).put(`/api/messages/${question.id}/vote`, { data: { choices: [0] } })).status();
  const event = { title: 'Party', starts_at: Date.now() + 3_600_000 };
  const planned = await (await as(bob).post(`/api/guilds/${guild}/events`, { data: event })).json();
  const go = async (who: Person) => (await as(who).put(`/api/events/${planned.id}/going`, { data: { remind: null } })).status();
  expect([await vote(bob), await go(cem), await go(ada)]).toEqual([204, 204, 204]);

  // Names as they are used in the guild.
  expect((await as(ada).put(`/api/guilds/${guild}/members/${ids.get(bob.name)}/nickname`, { data: { name: 'Bobby' } })).ok()).toBe(true);
  const shown = message(ada.page, 'Agreed?');
  await shown.getByRole('button', { name: 'Show names' }).click();
  await expect(shown).toContainText('Bobby');

  // Slow mode holds for posts and the replies to them.
  expect((await as(ada).patch(`/api/channels/${forum.id}`, { data: { slow_seconds: 60 } })).ok()).toBe(true);
  const write = async (who: Person, data: object) => (await as(who).post(`/api/channels/${forum.id}/messages`, { data: { body: 'x', ...data } })).status();
  expect(await write(bob, {})).toBe(400);
  expect(await write(bob, { title: 'Bob has an idea' })).toBe(201);
  expect(await write(bob, { title: 'Another' })).toBe(429);

  // Posts by someone who is blocked are folded, and what they do to an event is not announced.
  expect((await as(cem).put(`/api/blocks/${ids.get(bob.name)}`)).ok()).toBe(true);
  await cem.page.getByRole('button', { name: 'ideas' }).click();
  await expect(cem.page.getByRole('list', { name: 'Posts' })).toContainText('Post by someone you blocked');
  await expect(cem.page.getByRole('list', { name: 'Posts' })).not.toContainText('idea');
  const later = { ...event, starts_at: event.starts_at + 60_000 };
  expect((await as(bob).put(`/api/events/${planned.id}`, { data: later })).status()).toBe(204);
  await expect(ada.page.getByRole('alert')).toHaveText('Party has a new time');
  await expect(cem.page.getByRole('alert')).toHaveCount(0);

  // Whoever is timed out can only read.
  const timeout = `/api/guilds/${guild}/members/${ids.get(bob.name)}/timeout`;
  expect((await as(ada).put(timeout, { data: { minutes: 60, reason: '' } })).ok()).toBe(true);
  expect(await vote(bob)).toBe(403);
  expect(await go(bob)).toBe(403);
  expect((await as(bob).post(`/api/guilds/${guild}/events`, { data: event })).status()).toBe(403);
  expect((await as(bob).put(`/api/events/${planned.id}`, { data: event })).status()).toBe(403);

  // What is done to the events of others is in the log. People who leave are not coming.
  expect((await as(ada).put(`/api/events/${planned.id}`, { data: { ...later, title: 'Big party' } })).status()).toBe(204);
  const log = await (await as(ada).get(`/api/guilds/${guild}/log`)).json();
  expect(log.entries[0].what).toBe('changed the event Party');
  expect((await as(ada).delete(`/api/guilds/${guild}/members/${ids.get(cem.name)}`)).ok()).toBe(true);
  expect((await (await as(ada).get('/api/events')).json())[0].going).toEqual([ids.get(ada.name)]);
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('people can set a status, and times when they do not want to be disturbed', async ({ browser }) => {
  const { people } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  await say(ada.page, `hello ${id}`);
  const meta = message(bob.page, `hello ${id}`).locator('.meta');
  const shown = meta.getByRole('img', { name: 'Status: Eating' });
  const moon = meta.getByRole('img', { name: 'Do not disturb' });

  await ada.page.getByRole('button', { name: `Account: ${ada.name}` }).click();
  const account = ada.page.getByRole('dialog', { name: 'Account' });
  await account.getByLabel('Emoji').selectOption('🍕');
  await account.getByLabel('Status').fill('Eating');
  await account.getByLabel('How long').selectOption('For 1 hour');
  await account.getByRole('button', { name: 'Set status' }).click();
  await expect(shown).toHaveText('🍕');
  await expect(account.getByText(/^Goes away (today|tomorrow) at/)).toBeVisible();

  // Pausing by hand, and going on.
  await account.getByRole('button', { name: 'Pause notifications…' }).click();
  await ada.page.getByRole('dialog', { name: 'Pause notifications until' }).getByRole('button', { name: 'In 1 hour' }).click();
  await expect(moon).toBeVisible();
  await expect(account.getByText('Paused until')).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/status-account.png` });
  await openChat(bob.page, ada.name);
  await expect(bob.page.locator('.content > header')).toContainText('Eating');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/status-chat.png` });
  await account.getByRole('button', { name: 'Resume' }).click();
  const chat = bob.page.getByRole('navigation').getByRole('button', { name: ada.name });
  await expect(chat.getByRole('img', { name: 'Do not disturb' })).toHaveCount(0);

  // Hours that include this moment, also around midnight.
  const clock = (hours: number) => {
    const at = new Date(Date.now() + hours * 3_600_000);
    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  };
  await account.getByLabel('Every day from').fill(clock(-1));
  await account.getByLabel('to', { exact: true }).fill(clock(1));
  await account.getByRole('button', { name: 'Turn on hours' }).click();
  await expect(chat.getByRole('img', { name: 'Do not disturb' })).toBeVisible();
  // Until the answer is there, the fields are about to be filled in again.
  await expect(account.getByRole('button', { name: 'Change hours' })).toBeVisible();
  await account.getByLabel('Every day from').fill(clock(1));
  await account.getByLabel('to', { exact: true }).fill(clock(2));
  await account.getByRole('button', { name: 'Change hours' }).click();
  await expect(chat.getByRole('img', { name: 'Do not disturb' })).toHaveCount(0);

  // A status goes away by itself, for everyone.
  const { request } = ada.context;
  const set = (status: object) => request.put('/api/me/status', { data: status });
  expect((await set({ emoji: '🎧', text: 'Soon over', until: Date.now() + 1500 })).status()).toBe(204);
  await expect(chat.getByRole('img', { name: 'Status: Soon over' })).toBeVisible();
  await expect(chat.getByRole('img', { name: 'Status: Soon over' })).toHaveCount(0);
  await expect(account.getByRole('button', { name: 'Clear status' })).toHaveCount(0);
  for (const wrong of [
    { emoji: 'x', text: 'x' },
    { emoji: '🎧', text: ' ' },
    { emoji: '🎧', text: 'x'.repeat(81) },
    { emoji: '🎧', text: 'x', until: 1 },
  ]) {
    expect((await set(wrong)).status()).toBe(400);
  }
  for (const hours of [{ from: 60, to: 60, zone: 'UTC' }, { from: 0, to: 1440, zone: 'UTC' }, { from: 0, to: 1, zone: 'x' }]) {
    expect((await request.put('/api/me/quiet', { data: { until: null, hours } })).status()).toBe(400);
  }
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('messages can be kept for later, with a reminder, or be sent later', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  await say(ada.page, `keep ${id}`);
  await say(ada.page, `other ${id}`);
  const more = async (text: string, item: string) => {
    const own = message(bob.page, text);
    await own.hover();
    await own.getByRole('button', { name: 'More', exact: true }).click();
    await bob.page.locator('.menu-list').getByRole('button', { name: item }).click();
  };
  const button = bob.page.getByRole('button', { name: 'Inbox', exact: true });
  const later = bob.page.locator('.inbox');
  const saved = later.locator('.later').filter({ hasText: `keep ${id}` });

  await more(`keep ${id}`, 'Save for later');
  await button.click();
  await later.getByRole('button', { name: 'Saved' }).click();
  await expect(later.locator('.total')).toHaveText('1 saved');
  await expect(saved).toBeVisible();
  await expect(saved).toContainText('#general · Crew');

  // Reminders, through the server's clock.
  await saved.getByRole('button', { name: 'Remind me' }).click();
  const times = bob.page.getByRole('dialog', { name: 'Remind me' });
  await times.getByLabel('Another time').fill('2020-01-01T10:00');
  await times.getByRole('button', { name: 'Set time' }).click();
  await expect(times.getByRole('alert')).toHaveText('That time has passed');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/time.png` });
  await times.getByRole('button', { name: 'Tomorrow at 9:00' }).click();
  await expect(saved).toHaveCount(0);
  await later.getByRole('button', { name: 'Reminders' }).click();
  await expect(saved).toContainText('Reminder tomorrow at');
  const channels = await (await bob.context.request.get('/api/channels')).json();
  const channel = channels.find((c: any) => c.guild_id === guild && c.kind === 'text').id;
  const all = await (await bob.context.request.get(`/api/channels/${channel}/messages`)).json();
  const kept = all.messages.find((m: any) => m.body === `keep ${id}`).id;
  const remind = (who: Person, at: number) =>
    who.context.request.put(`/api/messages/${kept}/saved`, { data: { remind_at: at } });
  expect((await remind(bob, Date.now() + 1500)).status()).toBe(204);
  await expect(bob.page.getByText(`Reminder: ${ada.name}: keep ${id}`)).toBeVisible();
  await expect(button.locator('.news')).toHaveText('1');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/later.png` });
  await saved.getByRole('button', { name: 'Done' }).click();
  await expect(saved).toHaveCount(0);
  await expect(button.locator('.news')).toHaveCount(0);
  await bob.page.getByRole('button', { name, exact: true }).click();

  // What was saved goes away with the message.
  await more(`other ${id}`, 'Save for later');
  const mine = async (who: Person) => (await who.context.request.get('/api/later')).json();
  await expect.poll(async () => (await mine(bob)).saved.length).toBe(1);
  const other = all.messages.find((m: any) => m.body === `other ${id}`).id;
  expect((await ada.context.request.delete(`/api/messages/${other}`)).ok()).toBe(true);
  expect((await mine(bob)).saved).toEqual([]);

  // Writing now and sending later.
  const input = ada.page.getByRole('textbox', { name: /^Message #/ });
  await input.fill(`tomorrow **${id}**`);
  await ada.page.getByRole('button', { name: 'Schedule' }).click();
  await ada.page.getByRole('dialog', { name: 'Send later' }).getByRole('button', { name: 'In 3 hours' }).click();
  await expect(input).toHaveValue('');
  await ada.page.getByRole('button', { name: 'Inbox', exact: true }).click();
  await ada.page.locator('.inbox').getByRole('button', { name: 'Reminders' }).click();
  const waiting = ada.page.locator('.inbox .later');
  await expect(waiting).toContainText(`tomorrow ${id}`);
  await expect(bob.page.getByText(`tomorrow ${id}`)).toHaveCount(0);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/scheduled.png` });
  await waiting.getByRole('button', { name: 'Send now' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(bob.page.getByText(`tomorrow ${id}`)).toHaveCount(1);

  const schedule = (who: Person, body: string, wait: number) =>
    who.context.request.post(`/api/channels/${channel}/scheduled`, { data: { body, send_at: Date.now() + wait } });
  expect((await schedule(ada, `soon ${id}`, 1500)).status()).toBe(204);
  await expect(message(bob.page, `soon ${id}`)).toHaveCount(1, { timeout: 10_000 });
  expect((await schedule(ada, ' ', 1500)).status()).toBe(400);
  expect((await schedule(ada, 'x', 400 * 86_400_000)).status()).toBe(400);

  // Nobody else can use a channel or a message in this way, or touch what is waiting.
  const eve = await newUser(browser, 'eve');
  expect((await schedule(eve, 'x', 1500)).status()).toBe(404);
  expect((await remind(eve, Date.now())).status()).toBe(404);
  expect((await schedule(bob, `never ${id}`, 2500)).status()).toBe(204);
  const [entry] = (await mine(bob)).scheduled;
  expect((await ada.context.request.delete(`/api/scheduled/${entry.id}`)).status()).toBe(404);
  expect((await mine(ada)).scheduled).toEqual([]);

  // Someone who may no longer write there gets to know that it was not sent.
  const users = await (await ada.context.request.get(`/api/guilds/${guild}/members`)).json();
  const bobId = users.find((u: any) => u.name === bob.name).id;
  expect((await ada.context.request.delete(`/api/guilds/${guild}/members/${bobId}`)).ok()).toBe(true);
  await expect(button.locator('.news')).toHaveText('1', { timeout: 10_000 });
  await button.click();
  await later.getByRole('button', { name: 'Reminders' }).click();
  const failed = later.locator('.later').filter({ hasText: `never ${id}` });
  await expect(failed).toContainText('Not sent: That channel does not exist');
  await failed.getByRole('button', { name: 'Delete' }).click();
  await expect(failed).toHaveCount(0);
  expect((await mine(ada)).scheduled).toEqual([]);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('messages can be marked as unread, linked to and forwarded', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const id = unique();
  const crew = bob.page.getByRole('button', { name, exact: true });
  const general = bob.page.getByRole('button', { name: 'general', exact: true });
  const home = bob.page.getByRole('button', { name: 'Open Comms', exact: true });
  const line = bob.page.locator('.day.new');
  const shot = (page: Page, file: string) =>
    process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${file}.png` });

  // Marked as unread, a channel stays so while it is open, also when more arrives.
  await say(ada.page, `one ${id}`);
  await say(ada.page, `@${bob.name}, two ${id}`);
  await say(ada.page, `three ${id}`);
  await expect(message(bob.page, `three ${id}`)).toBeVisible();
  await expect(general).not.toHaveClass(/unread/);
  await expect(line).toHaveCount(0);
  await bob.page.waitForTimeout(500); // Telling the server what was read must not undo it.
  await openMenu(bob.page, `three ${id}`);
  await shot(bob.page, 'message-menu');
  await bob.page.keyboard.press('Escape');
  await act(bob.page, `one ${id}`, 'Mark as unread');
  await expect(general).toHaveClass(/unread/);
  await expect(general.locator('.pings')).toHaveText('1');
  const firstNew = bob.page.locator('.messages > div').filter({ has: line });
  await expect(firstNew).toContainText(`one ${id}`);
  await say(ada.page, `four ${id}`);
  await expect(message(bob.page, `four ${id}`)).toBeVisible();
  await expect(general).toHaveClass(/unread/);
  await shot(bob.page, 'unread');
  const listed = (await (await bob.context.request.get('/api/channels')).json()).find(
    (c: any) => c.guild_id === guild && c.kind === 'text',
  );
  expect(listed).toMatchObject({ unread: true, pings: 1 });
  // Coming back to it reads it, and shows where the news starts.
  await home.click();
  await expect(crew).toHaveClass(/unread/);
  const read = bob.page.waitForResponse(/\/read$/);
  await crew.click();
  await expect(crew).not.toHaveClass(/unread/);
  await expect(firstNew).toContainText(`one ${id}`);
  await read;
  await say(bob.page, `five ${id}`);
  await expect(line).toHaveCount(0);

  // A link leads to the message, also to a reply, for those who can see it.
  await reply(ada.page, `one ${id}`, `answer ${id}`);
  await ada.context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await act(ada.page, `answer ${id}`, 'Copy link');
  await expect(ada.page.getByRole('alert')).toContainText('Link copied');
  const link = await ada.page.evaluate(() => navigator.clipboard.readText());
  await say(ada.page, `look ${link}`);
  await bob.page.getByRole('link', { name: 'Link to a message' }).click();
  await expect(bob.page.getByText(`answer ${id}`)).toBeInViewport();
  await home.click();
  await expect(bob.page.getByText(`answer ${id}`)).toHaveCount(0);
  await bob.page.goto(link);
  await expect(bob.page.getByText(`answer ${id}`)).toBeInViewport();
  expect(bob.page.url()).not.toContain('message=');
  await home.click();
  await expect(bob.page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();
  const tab = await bob.context.newPage();
  await tab.goto(link);
  await expect(tab.getByText(`answer ${id}`)).toBeInViewport();
  await tab.close();
  await crew.click();
  const eve = await newUser(browser, 'eve');
  await eve.page.goto(link);
  await expect(eve.page.getByRole('alert')).toHaveText('That message does not exist');

  // Forwarding copies the text and the files, so the copy outlives the original.
  await ada.page.locator('input[type=file]').last().setInputFiles({
    name: `plan-${id}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from('the plan'),
  });
  await say(ada.page, `see **plan** ${id}`);
  const forwardTo = async (who: Person, row: string, to: string, comment: string) => {
    const own = who.page.locator('article').filter({ hasText: row }).last();
    await own.hover();
    await own.getByRole('button', { name: 'More', exact: true }).click();
    await who.page.locator('.menu-list').getByRole('button', { name: 'Forward' }).click();
    const dialog = who.page.getByRole('dialog', { name: 'Forward message' });
    await dialog.getByLabel('Find a channel or person').fill(to);
    await dialog.getByRole('radio').first().check();
    await dialog.getByLabel('Say something about it').fill(comment);
    await shot(who.page, 'forward');
    await dialog.getByRole('button', { name: 'Forward' }).click();
    await expect(dialog).toBeHidden();
  };
  await forwardTo(bob, `plan-${id}.txt`, eve.name, `for you ${id}`);
  await eve.page.getByRole('button', { name: 'Direct messages' }).click();
  const got = eve.page.locator('article').filter({ hasText: `for you ${id}` });
  await expect(got.locator('.forwarded')).toContainText(ada.name);
  await expect(got.locator('.forwarded strong').last()).toHaveText('plan');
  // Eve is not in that guild, and is not told its name.
  await expect(got).not.toContainText('general');
  const sent = await (await ada.context.request.get(`/api/channels/${listed.id}/messages`)).json();
  const original = sent.messages.find((m: any) => m.body.startsWith('see **plan**'));
  await ada.context.request.delete(`/api/messages/${original.id}`);
  const file = await got.getByRole('link', { name: `plan-${id}.txt` }).getAttribute('href');
  const download = await eve.context.request.get(file!);
  expect(await download.text()).toBe('the plan');
  await shot(eve.page, 'forwarded');

  // Forwarded once more, it still says who wrote it. The text can be found.
  await forwardTo(eve, `for you ${id}`, 'general', '');
  const { messages: found } = await (await eve.context.request.get(`/api/search?text=plan+${id}`)).json();
  expect(found.map((m: any) => [m.body, m.forwarded.author_name])).toEqual([
    ['', ada.name],
    [`for you ${id}`, ada.name],
  ]);

  // Nobody gets at messages in this way that they cannot see.
  const own = (await (await eve.context.request.get('/api/channels')).json())[0].id;
  const secret = sent.messages[0].id;
  const steal = await eve.context.request.post(`/api/channels/${own}/forwards`, { data: { message_id: secret } });
  expect(steal.status()).toBe(404);
  expect((await eve.context.request.get(`/api/messages/${secret}`)).status()).toBe(404);
  expect((await eve.context.request.put(`/api/messages/${secret}/unread`)).status()).toBe(404);
  const intrude = await eve.context.request.post(`/api/channels/${listed.id}/forwards`, { data: { message_id: found[0].id } });
  expect(intrude.status()).toBe(404);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('links show what is behind them, and authors can remove that', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const id = unique();
  // Addresses inside the server's own network must not be looked up.
  await say(ada.page, `> ${id}\nhttp://localhost:8080/ http://mongo/ https://example.com/`);
  const preview = message(bob.page, id).locator('.preview');
  await expect(preview).toHaveCount(1);
  await expect(preview).toContainText('Example Domain');
  await expect(preview.getByRole('link')).toHaveAttribute('href', 'https://example.com/');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/preview.png` });
  await expect(preview.getByRole('button')).toHaveCount(0);

  const own = message(ada.page, id);
  await own.locator('.preview').getByRole('button', { name: 'Remove preview' }).click();
  await expect(preview).toHaveCount(0);

  // A new link gets a new preview, and goes with the message.
  await act(ada.page, id, 'Edit');
  const box = ada.page.getByRole('textbox', { name: 'Edit message' });
  await box.fill(`> ${id}\nhttps://www.example.com/`);
  await box.press('Enter');
  await expect(preview.getByRole('link')).toHaveAttribute('href', 'https://www.example.com/');
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('older messages load on demand, and unread channels are marked', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const name = `history-${unique()}`;
  await makeAdmin(ada);
  await ada.page.getByRole('button', { name: /^Guild: / }).click();
  await ada.page.getByRole('textbox', { name: 'Channel name' }).fill(name);
  await ada.page.getByRole('button', { name: 'Add channel' }).click();
  await expect(ada.page.getByRole('heading', { name })).toBeVisible();

  const channels = await (await ada.context.request.get('/api/channels')).json();
  const { id } = channels.find((c: { name: string }) => c.name === name);
  for (let i = 1; i <= 60; i++) {
    await ada.context.request.post(`/api/channels/${id}/messages`, { data: { body: `line ${i}` } });
  }
  const entry = bob.page.getByRole('button', { name });
  await expect(entry).toHaveClass(/unread/);
  await entry.click();
  await expect(entry).not.toHaveClass(/unread/);
  await expect(bob.page.getByText('line 60', { exact: true })).toBeInViewport();
  await expect(bob.page.getByText('line 10', { exact: true })).toHaveCount(0);
  await bob.page.getByRole('button', { name: 'Load older messages' }).click();
  await expect(bob.page.getByText('line 1', { exact: true })).toBeAttached();
  await expect(bob.page.locator('article')).toHaveCount(60);
});

test('three people hear each other, and mute works', async ({ browser }) => {
  const users = [];
  for (const name of ['ada', 'bob', 'cem']) users.push(await newUser(browser, name));
  // All at once, which is the hardest case for the connection setup.
  await Promise.all(users.map((u) => joinVoice(u.page)));
  for (const u of users) {
    await expect(u.page.locator('.people li')).toHaveCount(3);
    await expectNewSound(u.page, 2);
  }
  const [ada, bob, cem] = users as [(typeof users)[0], (typeof users)[0], (typeof users)[0]];

  await expect(bob.page.locator('.people .speaking').first()).toBeVisible();
  // Computers choose the output in their own settings.
  await expect(bob.page.getByRole('button', { name: 'Sound output' })).toHaveCount(0);
  await ada.page.getByRole('main').getByRole('button', { name: 'Mute' }).click();
  await expect(bob.page.locator('.people li', { hasText: ada.name }).locator('.flags .icon')).toBeVisible();
  await bob.page.waitForTimeout(1000);
  await expectNewSound(bob.page, 1);

  await cem.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await expect(bob.page.locator('.people li')).toHaveCount(2);
  await ada.context.close(); // Closing the browser counts as leaving.
  await expect(bob.page.locator('.people li')).toHaveCount(1);
  expect([...bob.errors, ...cem.errors]).toEqual([]);
});

test('a microphone that the system took away is turned on again', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await ada.context.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints);
      (window as any).lastTrack = stream.getAudioTracks()[0];
      return stream;
    };
  });
  await ada.page.reload();
  await Promise.all([joinVoice(ada.page), joinVoice(bob.page)]);
  await expectNewSound(bob.page, 1);
  const takeAway = () =>
    ada.page.evaluate(() => {
      const track = (window as any).lastTrack as MediaStreamTrack;
      track.stop();
      track.dispatchEvent(new Event('ended'));
    });
  await takeAway();
  await expectNewSound(bob.page, 1);
  // Not at once when that happens again right away, but when the app is back on screen.
  await takeAway();
  await bob.page.waitForTimeout(1000);
  const before = await heard(bob.page);
  await bob.page.waitForTimeout(1500);
  expect(await heard(bob.page)).toEqual(before);
  await ada.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expectNewSound(bob.page, 1);
  // Who was muted stays muted.
  await ada.page.getByRole('main').getByRole('button', { name: 'Mute' }).click();
  await ada.page.waitForTimeout(5000);
  await takeAway();
  await ada.page.waitForTimeout(1500);
  expect(await ada.page.evaluate(() => (window as any).lastTrack.enabled)).toBe(false);
  expect(await ada.page.evaluate(() => (window as any).lastTrack.readyState)).toBe('live');
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('joining a call takes a held button, also when it moves meanwhile', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await ada.page.getByRole('button', { name: 'Lounge', exact: true }).first().click();
  const button = ada.page.getByRole('button', { name: 'Join voice' });
  const status = ada.page.locator('.voice-status strong');
  const press = async () => {
    const box = (await button.boundingBox())!;
    await ada.page.mouse.move(box.x + box.width / 2, box.y + 5);
    await ada.page.mouse.down();
    await expect(button).toHaveText('Let go');
    return box;
  };

  // Moving away from it is a change of mind.
  const box = await press();
  await ada.page.mouse.move(box.x + box.width / 2, box.y - 200);
  await expect(button).toHaveText('Hold to join');
  await ada.page.mouse.up();
  await expect(status).toHaveCount(0);

  const before = await press();
  await joinVoice(bob.page);
  await expect(speakerOf(ada.page, bob.name)).toBeVisible();
  expect((await button.boundingBox())!.y).not.toBe(before.y);
  await ada.page.mouse.up();
  await expect(status).toHaveText('Connected');
  await expectPing(ada.page.getByRole('group', { name: 'Voice controls' }));
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

const speakerOf = (page: Page, person: string) => page.locator('.people li', { hasText: person });

async function options(page: Page, person: string) {
  await speakerOf(page, person).getByRole('button', { name: `Options for ${person}` }).click();
  return page.getByRole('dialog', { name: person });
}

/** The loudest sample that the audio elements play within a bit more than a second. */
const loudness = (page: Page) =>
  page.evaluate(async () => {
    const context = new AudioContext();
    const probes = [...document.querySelectorAll('audio')]
      .filter((el) => !el.paused && !el.muted && el.srcObject)
      .map((el) => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 8192;
        context.createMediaStreamSource(el.srcObject as MediaStream).connect(analyser);
        return { el, analyser };
      });
    let peak = 0;
    // The test microphone beeps once per second.
    for (let i = 0; i < 30; i++) {
      await new Promise((done) => setTimeout(done, 50));
      for (const { el, analyser } of probes) {
        const samples = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(samples);
        peak = Math.max(peak, ...samples.map((v) => Math.abs(v) * el.volume));
      }
    }
    await context.close();
    return peak;
  });

const slide = (dialog: Locator, label: string, value: number) =>
  dialog.getByLabel(label, { exact: true }).fill(String(value));

test('everyone chooses how loud they hear the others', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  await expectNewSound(ada.page, 1);
  const normal = await loudness(ada.page);
  expect(normal).toBeGreaterThan(0.02);

  const dialog = await options(ada.page, bob.name);
  // Nobody manages calls here, so there is nothing else to choose.
  await expect(dialog.getByRole('button')).toHaveText(['Close']);
  await slide(dialog, 'Volume', 25);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/volume.png` });
  await expect.poll(() => loudness(ada.page)).toBeLessThan(normal * 0.5);
  await slide(dialog, 'Volume', 200);
  await expect.poll(() => loudness(ada.page)).toBeGreaterThan(normal * 1.4);
  await slide(dialog, 'Volume', 0);
  expect(await loudness(ada.page)).toBe(0);
  await slide(dialog, 'Volume', 50);

  // It is kept for the next call. The sound that someone shares has a volume of its own.
  await ada.page.reload();
  await joinVoice(ada.page);
  await expect.poll(() => loudness(ada.page)).toBeGreaterThan(0);
  expect(await loudness(ada.page)).toBeLessThan(normal * 0.8);
  await bob.page.getByRole('main').getByRole('button', { name: 'Share screen' }).click();
  await expect.poll(() => loudness(ada.page)).toBeGreaterThan(0.7);
  await options(ada.page, bob.name);
  await expect(dialog.getByLabel('Volume', { exact: true })).toHaveValue('50');
  await slide(dialog, 'Volume of the shared screen', 0);
  await expect.poll(() => loudness(ada.page)).toBeLessThan(normal * 0.8);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('deafening silences everyone, and mutes until it is undone', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  const own = ada.page.getByRole('main');
  await expect.poll(() => loudness(ada.page)).toBeGreaterThan(0.02);
  await own.getByRole('button', { name: 'Deafen', exact: true }).click();
  expect(await loudness(ada.page)).toBe(0);
  await expect(own.getByRole('button', { name: 'Unmute' })).toBeVisible();
  await expect(speakerOf(bob.page, ada.name).locator('.flags .icon')).toHaveCount(2);
  await bob.page.waitForTimeout(500);
  await expectNewSound(bob.page, 0);
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/deafened.png` });
  await own.getByRole('button', { name: 'Undeafen' }).click();
  await expect(own.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
  await expect.poll(() => loudness(ada.page)).toBeGreaterThan(0.02);
  await expectNewSound(bob.page, 1);

  // Speaking ends it too. Someone who was muted before stays muted.
  await own.getByRole('button', { name: 'Deafen', exact: true }).click();
  await own.getByRole('button', { name: 'Unmute' }).click();
  await expect(own.getByRole('button', { name: 'Deafen', exact: true })).toBeVisible();
  await own.getByRole('button', { name: 'Mute', exact: true }).click();
  await own.getByRole('button', { name: 'Deafen', exact: true }).click();
  await own.getByRole('button', { name: 'Undeafen' }).click();
  await expect(own.getByRole('button', { name: 'Unmute' })).toBeVisible();
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('push to talk sends only while a key or button is held', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  const own = ada.page.getByRole('main');
  await own.getByRole('button', { name: 'Sound settings' }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Sound settings' });
  await dialog.getByLabel('Push to talk').check();
  await dialog.getByRole('button', { name: 'Change' }).click();
  await ada.page.keyboard.press('t');
  await expect(dialog.getByText('Key: T')).toBeVisible();
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/microphone.png` });
  await dialog.getByRole('button', { name: 'Done' }).click();
  await ada.page.waitForTimeout(500);
  await expectNewSound(bob.page, 0);
  // Not pressing it is not the same as being muted.
  await expect(speakerOf(bob.page, ada.name).locator('.flags .icon')).toHaveCount(0);

  await ada.page.keyboard.down('t');
  await expect(own.getByRole('button', { name: 'Talking' })).toBeVisible();
  await expectNewSound(bob.page, 1);
  await ada.page.keyboard.up('t');
  await expect(own.getByRole('button', { name: 'Hold to talk' })).toBeVisible();
  await ada.page.waitForTimeout(500);
  await expectNewSound(bob.page, 0);

  await own.getByRole('button', { name: 'Hold to talk' }).hover();
  await ada.page.mouse.down();
  await expectNewSound(bob.page, 1);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/talk.png` });
  await ada.page.mouse.up();
  await expect(own.getByRole('button', { name: 'Hold to talk' })).toBeVisible();

  // Writing the letter in a message does not turn on the microphone.
  await ada.page.getByRole('button', { name: 'general' }).click();
  await ada.page.getByRole('textbox', { name: /^Message #/ }).focus();
  await ada.page.keyboard.down('t');
  await expect(ada.page.getByRole('textbox', { name: /^Message #/ })).toHaveValue('t');
  await expect(ada.page.locator('.voice-bar').getByRole('button', { name: 'Hold to talk' })).toBeVisible();
  await ada.page.keyboard.up('t');
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

/** Replaces the microphone with one that does what the test says: `speak`, `type` or nothing. */
async function useStudio({ page }: Person) {
  await page.evaluate(() => {
    const w = window as any;
    const rate = 48_000;
    /** Vowels, one after the other, each shaped by three resonances like those of a mouth. */
    const speech = () => {
      const samples = new Float32Array(rate * 4);
      const vowels = [
        [700, 1200, 2600],
        [300, 2300, 3000],
        [500, 900, 2500],
        [400, 1900, 2600],
      ];
      const state = [0, 0, 0].map(() => [0, 0]);
      let phase = 0;
      for (let i = 0; i < samples.length; i++) {
        const t = i / rate;
        const syllable = Math.floor(t / 0.22);
        const loud = syllable % 6 === 5 ? 0 : Math.sin(Math.PI * ((t % 0.22) / 0.22));
        phase += (120 + 20 * Math.sin(t * 3) + 15 * Math.sin(syllable * 2)) / rate;
        const pulse = phase >= 1 ? 1 : 0;
        phase -= pulse;
        vowels[syllable % 4]!.forEach((f, k) => {
          const decay = Math.exp((-Math.PI * (80 + 40 * k)) / rate);
          const [a, b] = state[k] as [number, number];
          const now = pulse + 2 * decay * Math.cos((2 * Math.PI * f) / rate) * a - decay * decay * b;
          state[k] = [now, a];
          samples[i]! += now * (1 - decay) * [1.5, 0.9, 0.45][k]! * loud;
        });
      }
      return samples;
    };
    /** Short bursts of noise. */
    const typing = () => {
      const samples = new Float32Array(rate * 4);
      for (let start = 0; start < samples.length; start += Math.floor(rate * (0.1 + 0.08 * Math.random()))) {
        for (let i = 0; i < rate * 0.03 && start + i < samples.length; i++) {
          samples[start + i] = 0.25 * (Math.random() * 2 - 1) * Math.exp(-i / (rate * 0.006));
        }
      }
      return samples;
    };
    const context = new AudioContext({ sampleRate: rate });
    const gains = Object.entries({ speak: speech(), type: typing() }).map(([what, samples]) => {
      const buffer = context.createBuffer(1, samples.length, rate);
      buffer.copyToChannel(samples, 0);
      const source = new AudioBufferSourceNode(context, { buffer, loop: true });
      const gain = new GainNode(context, { gain: 0 });
      source.connect(gain);
      source.start();
      return { what, gain };
    });
    w.studio = (what: string) => gains.forEach((g) => (g.gain.gain.value = g.what === what ? 1 : 0));
    w.asked = [];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      w.asked.push(constraints!.audio);
      const out = context.createMediaStreamDestination();
      gains.forEach(({ gain }) => gain.connect(out));
      return out.stream;
    };
  });
}

/** Sound energy that arrives during a second and a half, after things have settled. */
async function energy(page: Page) {
  await page.waitForTimeout(700);
  const sum = async () => (await heard(page)).reduce((a, b) => a + b, 0);
  const before = await sum();
  await page.waitForTimeout(1500);
  return (await sum()) - before;
}

const doing = ({ page }: Person, what: string) => page.evaluate((w) => (window as any).studio(w), what);

test('typing is taken out of the microphone, and it opens for a voice', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await useStudio(ada);
  await joinVoice(bob.page);
  await joinVoice(ada.page);
  await doing(ada, 'type');
  const typed = await energy(bob.page);
  await doing(ada, 'speak');
  const spoken = await energy(bob.page);
  expect(Math.min(typed, spoken)).toBeGreaterThan(1e-3);

  // Only the noise removal.
  await ada.page.getByRole('main').getByRole('button', { name: 'Sound settings' }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Sound settings' });
  await dialog.getByLabel('Strong').check();
  await expect.poll(() => ada.page.evaluate(() => (window as any).asked.length)).toBe(2);
  const stillSpoken = await energy(bob.page);
  expect(stillSpoken).toBeGreaterThan(spoken / 3);
  await doing(ada, 'type');
  expect(await energy(bob.page)).toBeLessThan(typed / 5);

  // And nothing at all while nobody speaks. That does not need the microphone to be opened again.
  await dialog.getByLabel('When I speak').check();
  expect(await energy(bob.page)).toBeLessThan(typed / 1000);
  await doing(ada, 'speak');
  expect(await energy(bob.page)).toBeGreaterThan(spoken / 3);
  await expect(dialog.getByText('could not start')).toBeHidden();
  if (process.env.SHOTS) await dialog.screenshot({ path: `${process.env.SHOTS}/sound-settings.png` });

  // The rest is up to the browser.
  await dialog.getByLabel('Off', { exact: true }).check();
  await dialog.getByLabel('Remove echo').uncheck();
  await dialog.getByLabel('Even out').uncheck();
  await expect
    .poll(() => ada.page.evaluate(() => (window as any).asked.at(-1)))
    .toMatchObject({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
  expect(await energy(bob.page)).toBeGreaterThan(spoken / 3);
  // Muting still works on what the filter lets through.
  await dialog.getByRole('button', { name: 'Done' }).click();
  await ada.page.getByRole('main').getByRole('button', { name: 'Mute', exact: true }).click();
  expect(await energy(bob.page)).toBeLessThan(typed / 1000);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('without any choice, a computer filters the microphone from the start', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  // An empty choice is as good as none, and keeps `newUser` from making one.
  await ada.context.addInitScript(() => localStorage.setItem('sound-settings', '{}'));
  await ada.page.reload();
  await useStudio(ada);
  await joinVoice(bob.page);
  await joinVoice(ada.page);
  expect(await ada.page.evaluate(() => (window as any).asked)).toMatchObject([{ noiseSuppression: false }]);
  await doing(ada, 'type');
  expect(await energy(bob.page)).toBeLessThan(1e-5);
  await doing(ada, 'speak');
  expect(await energy(bob.page)).toBeGreaterThan(1e-3);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('the soft noise is off until someone turns it on', async ({ browser }) => {
  const ada = await newUser(browser, 'ada');
  const open = async () => {
    await joinVoice(ada.page);
    await ada.page.getByRole('main').getByRole('button', { name: 'Sound settings' }).click();
    return ada.page.getByRole('dialog', { name: 'Sound settings' }).getByLabel('Soft noise');
  };
  // Saved together with another change while it was still on from the start.
  await ada.page.evaluate(() => localStorage.setItem('sound-settings', '{"mode":"open","comfort":true}'));
  await ada.page.reload();
  const soft = await open();
  await expect(soft).not.toBeChecked();
  await soft.check();
  await ada.page.reload();
  await expect(await open()).toBeChecked();
  expect(ada.errors).toEqual([]);
});

test('the microphone still works where the filter does not', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await useStudio(ada);
  await ada.page.evaluate(() => {
    AudioWorklet.prototype.addModule = () => Promise.reject(new Error('not today'));
  });
  await joinVoice(bob.page);
  await joinVoice(ada.page);
  await doing(ada, 'speak');
  await ada.page.getByRole('main').getByRole('button', { name: 'Sound settings' }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Sound settings' });
  await dialog.getByLabel('Strong').check();
  await expect(dialog.getByText('could not start')).toBeVisible();
  expect(await energy(bob.page)).toBeGreaterThan(1e-4);
});

test('other sounds make room for voices, and pauses are not silent', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await useStudio(ada);
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  await ada.page.getByRole('main').getByRole('button', { name: 'Share screen' }).click();
  await expect(bob.page.locator('audio')).toHaveCount(2);
  const volumes = () =>
    bob.page.evaluate(() => [...document.querySelectorAll('audio')].slice(0, 2).map((a) => a.volume).sort());

  await doing(ada, 'speak');
  await bob.page.getByRole('main').getByRole('button', { name: 'Sound settings' }).click();
  const dialog = bob.page.getByRole('dialog', { name: 'Sound settings' });
  expect(await volumes()).toEqual([1, 1]);
  await dialog.getByLabel('Quieter screens').check();
  await expect.poll(volumes).toEqual([0.3, 1]);
  await doing(ada, 'nothing');
  await expect.poll(volumes).toEqual([1, 1]);

  // A noise far too quiet to get in the way.
  await dialog.getByLabel('Soft noise').check();
  await expect(bob.page.locator('audio')).toHaveCount(3);
  const noise = () =>
    bob.page.evaluate(async () => {
      const el = [...document.querySelectorAll('audio')].at(-1)!;
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(el.srcObject as MediaStream).connect(analyser);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      void context.close();
      return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
    });
  await expect.poll(noise).toBeGreaterThan(0.0005);
  expect(await noise()).toBeLessThan(0.003);
  await doing(ada, 'speak');
  await expect.poll(noise).toBeLessThan(0.0001);
  await doing(ada, 'nothing');
  await expect.poll(noise).toBeGreaterThan(0.0005);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await bob.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await expect.poll(() => bob.page.evaluate(() => document.querySelector('audio')!.paused)).toBe(true);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('channels can be dragged into another order', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob');
  const [ada, bob] = people as [Person, Person];
  const owner = ada.context.request;
  const create = async (name: string, kind: string, section_id = '') => {
    const made = await owner.post('/api/channels', { data: { guild_id: guild, name, kind, section_id } });
    return (await made.json()).id as string;
  };
  const addSection = async (name: string) =>
    (await (await owner.post(`/api/guilds/${guild}/sections`, { data: { name } })).json()).id as string;
  const work = await addSection('Work');
  await addSection('Fun');
  const plans = await create('plans', 'text');
  const notes = await create('notes', 'text');
  const todo = await create('todo', 'text', work);

  const order = (page: Page) =>
    page.locator('.channels').evaluate((list) =>
      [...list.querySelectorAll('li > .channel > .name, .fold > .name')].map((e) => e.textContent),
    );
  /** Everyone sees the same. */
  const expectOrder = async (...names: string[]) => {
    for (const { page } of people) await expect.poll(() => order(page)).toEqual(names);
  };
  const button = (page: Page, channel: string) =>
    page.locator('.channels').getByRole('button', { name: channel, exact: true });
  const spot = async (page: Page, channel: string, part = 0.5) => {
    const box = (await button(page, channel).boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height * part };
  };
  const hold = async (page: Page, channel: string) => {
    const { x, y } = await spot(page, channel);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 10, y, { steps: 3 });
  };
  /** To the upper or lower part of another one. */
  const drag = async (channel: string, to: string, part: number) => {
    await hold(ada.page, channel);
    await expect(ada.page.locator('.dragged')).toHaveText(channel);
    const { x, y } = await spot(ada.page, to, part);
    await ada.page.mouse.move(x, y, { steps: 5 });
  };
  const line = ada.page.locator('.drop-above, .drop-end, .channels .drop-target');

  // At first text is above voice.
  await expectOrder('general', 'plans', 'notes', 'Lounge', 'Work', 'todo');
  await button(ada.page, 'general').click();
  await drag('notes', 'general', 0.2);
  await expect(line).toHaveCount(1);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/order.png` });
  await ada.page.mouse.up();
  await expectOrder('notes', 'general', 'plans', 'Lounge', 'Work', 'todo');
  await expect(ada.page.getByRole('heading', { name: 'general' })).toBeVisible(); // It did not open.
  await drag('Lounge', 'general', 0.2);
  await ada.page.mouse.up();
  await expectOrder('notes', 'Lounge', 'general', 'plans', 'Work', 'todo');

  // Into other sections, also empty ones and folded ones.
  await drag('plans', 'todo', 0.8);
  await ada.page.mouse.up();
  await expectOrder('notes', 'Lounge', 'general', 'Work', 'todo', 'plans');
  await expect(ada.page.getByRole('heading', { name: 'Fun' })).toHaveCount(0);
  await hold(ada.page, 'notes');
  const fun = (await ada.page.getByRole('heading', { name: 'Fun' }).boundingBox())!;
  await ada.page.mouse.move(fun.x + 20, fun.y + fun.height / 2, { steps: 5 });
  await expect(line).toHaveText('Fun');
  await ada.page.mouse.up();
  await expectOrder('Lounge', 'general', 'Work', 'todo', 'plans', 'Fun', 'notes');
  await button(ada.page, 'Work').click();
  await expect(button(ada.page, 'todo')).toHaveCount(0);
  await drag('notes', 'Work', 0.5);
  await ada.page.mouse.up();
  await expect.poll(() => order(bob.page)).toEqual(['Lounge', 'general', 'Work', 'todo', 'plans', 'notes']);
  await ada.page.waitForTimeout(100); // Right after letting go, a click counts for nothing.
  await button(ada.page, 'Work').click();
  await expectOrder('Lounge', 'general', 'Work', 'todo', 'plans', 'notes');

  // Nothing happens when it is let go where it was, outside of the list, or after Escape.
  const moves: string[] = [];
  for (const { page } of people) page.on('request', (r) => r.method() === 'PUT' && r.url().endsWith('/place') && moves.push(r.url()));
  await hold(ada.page, 'todo');
  await expect(line).toHaveCount(0);
  await ada.page.mouse.up();
  await expect(ada.page.getByRole('heading', { name: 'general' })).toBeVisible();
  await hold(ada.page, 'todo');
  await ada.page.mouse.move(700, 300, { steps: 5 });
  await expect(ada.page.locator('.dragged')).toBeVisible();
  await expect(line).toHaveCount(0);
  await ada.page.mouse.up();
  await drag('todo', 'general', 0.2);
  await expect(line).toHaveCount(1);
  await ada.page.keyboard.press('Escape');
  await expect(ada.page.locator('.dragged')).toHaveCount(0);
  await ada.page.mouse.up();
  // Others cannot drag them, and the server refuses it too.
  await hold(bob.page, 'todo');
  await expect(bob.page.locator('.dragged')).toHaveCount(0);
  await bob.page.mouse.up();
  const place = (who: Person, channel: string, data: object) =>
    who.context.request.put(`/api/channels/${channel}/place`, { data });
  expect((await place(bob, todo, { section_id: '', before: null })).status()).toBe(403);
  expect((await place(ada, todo, { section_id: '', before: plans })).status()).toBe(409);
  expect((await place(ada, todo, { section_id: guild, before: null })).status()).toBe(404);
  expect(moves).toEqual([]);
  // A click still opens one.
  await button(ada.page, 'todo').click();
  await expect(ada.page.getByRole('heading', { name: 'todo' })).toBeVisible();

  // Moving to the same spot again and again runs out of numbers in between, which nobody notices.
  for (let i = 0; i < 60; i++) {
    const moved = i % 2 ? plans : notes;
    const other = i % 2 ? notes : plans;
    expect((await place(ada, moved, { section_id: work, before: other })).status()).toBe(204);
  }
  await expectOrder('Lounge', 'general', 'Work', 'todo', 'plans', 'notes');

  // It stays so after opening the app again, and new channels go below the others of their kind.
  await bob.page.reload();
  await create('ideas', 'text');
  await expectOrder('Lounge', 'general', 'ideas', 'Work', 'todo', 'plans', 'notes');

  // With a finger, after resting it. Otherwise it scrolls, and a tap opens the channel.
  for (let i = 0; i < 15; i++) await create(`more-${i}`, 'text');
  const context = await browser.newContext({
    storageState: await ada.context.storageState(),
    viewport: { width: 390, height: 700 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  contexts.push(context);
  const phone = await context.newPage();
  await phone.goto('/');
  await phone.getByRole('button', { name: 'Channels', exact: true }).tap();
  await phone.getByRole('button', { name, exact: true }).tap();
  if (!(await phone.locator('.menu-open').count())) {
    await phone.getByRole('button', { name: 'Channels', exact: true }).tap();
  }
  await expect(button(phone, 'more-3')).toBeVisible();
  await phone.waitForTimeout(400); // The list slides in.
  const cdp = await context.newCDPSession(phone);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const swipe = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', { x: from.x, y: from.y + ((to.y - from.y) * i) / 10 });
      await phone.waitForTimeout(16);
    }
  };
  const scrolled = () => phone.locator('.channels').evaluate((el) => el.scrollTop);
  let from = await spot(phone, 'more-3');
  await touch('touchStart', from);
  await swipe(from, { x: from.x, y: from.y - 120 });
  await expect(phone.locator('.dragged')).toHaveCount(0);
  await touch('touchEnd');
  await expect.poll(scrolled).toBeGreaterThan(50);
  await phone.locator('.channels').evaluate((el) => (el.scrollTop = 0));
  await phone.waitForTimeout(500);
  from = await spot(phone, 'more-3');
  const still = await scrolled();
  await touch('touchStart', from);
  await expect(phone.locator('.dragged')).toHaveText('more-3');
  await swipe(from, await spot(phone, 'ideas', 0.2));
  await expect(phone.locator('.drop-above')).toContainText('ideas');
  if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/order-phone.png` });
  expect(await scrolled()).toBe(still);
  await touch('touchEnd');
  await expect.poll(async () => (await order(phone)).slice(0, 4)).toEqual(['Lounge', 'general', 'more-3', 'ideas']);
  await expect(phone.locator('.menu-open')).toHaveCount(1); // It did not open.
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('people can be dragged to another voice channel', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const make = (name: string, kind = 'voice') =>
    ada.context.request.post('/api/channels', { data: { guild_id: guild, name, kind } });
  await make('Quiet room');
  await joinVoice(bob.page);
  await joinVoice(cem.page);

  const entry = (page: Page, channel: string) =>
    page.locator('[data-call]').filter({ has: page.getByRole('button', { name: channel, exact: true }) });
  const person = (page: Page, channel: string, who: Person) =>
    entry(page, channel).locator('.occupants li').filter({ hasText: who.name });
  const middle = async (locator: Locator) => {
    const box = (await locator.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const button = (page: Page, channel: string) => page.getByRole('button', { name: channel, exact: true });
  const grab = async (page: Page, who: Locator, ...path: { x: number; y: number }[]) => {
    const { x, y } = await middle(who);
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const to of path) await page.mouse.move(to.x, to.y, { steps: 5 });
  };
  const ghost = ada.page.locator('.dragged');

  // With the mouse, from outside of the call.
  await expect(person(ada.page, 'Lounge', bob)).toBeVisible();
  const quiet = await middle(button(ada.page, 'Quiet room'));
  await grab(ada.page, person(ada.page, 'Lounge', bob), quiet);
  await expect(ghost).toHaveText(new RegExp(bob.name));
  await expect(entry(ada.page, 'Quiet room')).toHaveClass(/drop-target/);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/drag.png` });
  await ada.page.mouse.up();
  await expect(ghost).toHaveCount(0);
  await expect(person(ada.page, 'Quiet room', bob)).toBeVisible();
  await expect(person(ada.page, 'Lounge', bob)).toHaveCount(0);
  await expect(bob.page.getByRole('alert')).toHaveText('A moderator moved you to Quiet room');
  await expect(bob.page.locator('.voice-status strong')).toHaveText('Connected');

  // Nobody is moved by letting go elsewhere, where they already are, or after Escape.
  const moves: string[] = [];
  ada.page.on('request', (r) => r.method() === 'PUT' && moves.push(r.url()));
  const lounge = await middle(button(ada.page, 'Lounge'));
  await grab(ada.page, person(ada.page, 'Quiet room', bob), { x: 700, y: 400 });
  await expect(ghost).toBeVisible();
  await expect(ada.page.locator('.drop-target')).toHaveCount(0);
  await ada.page.mouse.up();
  await grab(ada.page, person(ada.page, 'Lounge', cem), { x: 700, y: 400 }, lounge);
  await expect(ghost).toBeVisible();
  await expect(ada.page.locator('.drop-target')).toHaveCount(0);
  await ada.page.mouse.up();
  await grab(ada.page, person(ada.page, 'Quiet room', bob), lounge);
  await expect(entry(ada.page, 'Lounge')).toHaveClass(/drop-target/);
  await ada.page.keyboard.press('Escape');
  await expect(ghost).toHaveCount(0);
  await ada.page.mouse.up();

  // Everyone can drag themselves, and keeps what they had turned on.
  await cem.page.getByRole('main').getByRole('button', { name: 'Mute', exact: true }).click();
  await grab(cem.page, person(cem.page, 'Lounge', cem), await middle(button(cem.page, 'Quiet room')));
  await expect(entry(cem.page, 'Quiet room')).toHaveClass(/drop-target/);
  await cem.page.mouse.up();
  await expect(person(ada.page, 'Quiet room', cem)).toBeVisible();
  await expect(cem.page.getByRole('heading', { name: 'Quiet room' })).toBeVisible();
  await expect(cem.page.locator('.voice-status strong')).toHaveText('Connected');
  await expect(cem.page.getByRole('main').getByRole('button', { name: 'Unmute', exact: true })).toBeVisible();
  await expect(cem.page.getByRole('alert')).toHaveCount(0);
  await expectNewSound(cem.page, 1);

  // Only to where they may join calls, and that is not in the log of what moderators did.
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const idOfChannel = (name: string) => channels.find((c: any) => c.guild_id === guild && c.name === name).id;
  const voice = { permission: 'voice', everyone: false, group_ids: [], admins: true };
  const rules = (...all: object[]) =>
    ada.context.request.put(`/api/channels/${idOfChannel('Lounge')}/rules`, { data: all });
  expect((await rules(voice)).status()).toBe(204);
  await expect(person(cem.page, 'Quiet room', cem)).not.toHaveClass(/movable/);
  const byHand = await cem.context.request.put(`/api/guilds/${guild}/calls/${await idOf(cem)}/channel`, {
    data: { channel_id: idOfChannel('Lounge') },
  });
  expect(byHand.status()).toBe(403);
  expect((await rules()).status()).toBe(204);
  await expect(person(cem.page, 'Quiet room', cem)).toHaveClass(/movable/);
  const log = await (await ada.context.request.get(`/api/guilds/${guild}/log`)).json();
  expect(log.entries.filter((e: any) => e.what.includes(`moved ${cem.name}`))).toEqual([]);
  await grab(cem.page, person(cem.page, 'Quiet room', cem), await middle(button(cem.page, 'Lounge')));
  await cem.page.mouse.up();
  await expect(person(ada.page, 'Lounge', cem)).toBeVisible();

  // Nobody is moved when they leave meanwhile.
  await grab(ada.page, person(ada.page, 'Lounge', cem), await middle(button(ada.page, 'Quiet room')));
  await expect(ghost).toBeVisible();
  await cem.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await expect(ghost).toHaveCount(0);
  await ada.page.mouse.up();
  expect(moves).toEqual([]);

  // Who does not moderate calls cannot drag others.
  await grab(cem.page, person(cem.page, 'Quiet room', bob), await middle(button(cem.page, 'Lounge')));
  await expect(cem.page.locator('.dragged')).toHaveCount(0);
  await cem.page.mouse.up();

  // With a finger, after resting it. Otherwise it scrolls.
  for (let i = 0; i < 20; i++) expect((await make(`more-${i}`, 'text')).status()).toBe(201);
  const context = await browser.newContext({
    storageState: await ada.context.storageState(),
    viewport: { width: 390, height: 700 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  contexts.push(context);
  const phone = await context.newPage();
  await phone.goto('/');
  await phone.getByRole('button', { name: 'Channels', exact: true }).tap();
  await phone.getByRole('button', { name, exact: true }).tap();
  if (!(await phone.locator('.menu-open').count())) {
    await phone.getByRole('button', { name: 'Channels', exact: true }).tap();
  }
  const row = person(phone, 'Quiet room', bob);
  await row.scrollIntoViewIfNeeded();
  await phone.waitForTimeout(400); // The list slides in.
  const cdp = await context.newCDPSession(phone);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const scrolled = () => phone.locator('.channels').evaluate((el) => el.scrollTop);
  const swipe = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', { x: from.x + ((to.x - from.x) * i) / 10, y: from.y + ((to.y - from.y) * i) / 10 });
      await phone.waitForTimeout(16);
    }
  };

  const before = await scrolled();
  expect(before).toBeGreaterThan(100);
  let from = await middle(row);
  await touch('touchStart', from);
  await swipe(from, { x: from.x, y: from.y + 100 });
  await expect(phone.locator('.dragged')).toHaveCount(0);
  await touch('touchEnd');
  await expect.poll(scrolled).toBeLessThan(before - 50);

  await row.scrollIntoViewIfNeeded();
  await phone.waitForTimeout(500);
  from = await middle(row);
  const still = await scrolled();
  await touch('touchStart', from);
  await expect(phone.locator('.dragged')).toBeVisible();
  await swipe(from, await middle(button(phone, 'Lounge')));
  await expect(entry(phone, 'Lounge')).toHaveClass(/drop-target/);
  expect(await scrolled()).toBe(still);
  if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/drag-phone.png` });
  await touch('touchEnd');
  await expect(person(phone, 'Lounge', bob)).toBeVisible();
  await expect(bob.page.getByRole('alert')).toHaveText('A moderator moved you to Lounge');

  // At the end of the list, it scrolls by itself.
  await phone.waitForTimeout(300);
  from = await middle(person(phone, 'Lounge', bob));
  const top = (await phone.locator('.channels').boundingBox())!.y;
  await touch('touchStart', from);
  await expect(phone.locator('.dragged')).toBeVisible();
  await swipe(from, { x: from.x, y: top + 20 });
  await expect.poll(scrolled).toBe(0);
  await touch('touchEnd');
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('moderators can mute, move and disconnect people in calls', async ({ browser }) => {
  const { people, guild } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  const { request } = ada.context;
  const make = async (name: string) =>
    (await request.post('/api/channels', { data: { guild_id: guild, name, kind: 'voice' } })).json();
  const quiet = await make('Quiet room');
  const closed = await make('Closed');
  const view = { permission: 'view', everyone: false, group_ids: [], admins: true };
  expect((await request.put(`/api/channels/${closed.id}/rules`, { data: [view] })).status()).toBe(204);
  for (const u of people) await joinVoice(u.page);
  await expectNewSound(cem.page, 2);

  // Muted for everyone, which joining again does not undo.
  let dialog = await options(ada.page, bob.name);
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/moderate.png` });
  await dialog.getByRole('button', { name: 'Mute for everyone' }).click();
  await expect(dialog.getByRole('button', { name: 'Let them speak again' })).toBeVisible();
  const own = bob.page.getByRole('main');
  await expect(own.getByRole('button', { name: 'Muted by a moderator' })).toBeDisabled();
  await cem.page.waitForTimeout(500);
  await expectNewSound(cem.page, 1);
  await own.getByRole('button', { name: 'Leave voice' }).click();
  await joinVoice(bob.page);
  await expect(own.getByRole('button', { name: 'Muted by a moderator' })).toBeDisabled();
  await expectNewSound(cem.page, 1);
  await expect(dialog).toBeHidden(); // It was about someone who had left.
  dialog = await options(ada.page, bob.name);
  await dialog.getByRole('button', { name: 'Let them speak again' }).click();
  await expect(own.getByRole('button', { name: 'Mute', exact: true })).toBeEnabled();
  await expectNewSound(cem.page, 2);

  // Moved, with what they had turned on. Only to where they can be.
  await own.getByRole('button', { name: 'Turn camera on' }).click();
  await expect(ada.page.locator('video')).toHaveCount(1);
  await dialog.getByLabel('Channel to move to').selectOption('Closed');
  await dialog.getByRole('button', { name: 'Move' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('This person is not allowed to join calls there');
  await dialog.getByLabel('Channel to move to').selectOption('Quiet room');
  await dialog.getByRole('button', { name: 'Move' }).click();
  await expect(bob.page.getByRole('heading', { name: 'Quiet room' })).toBeVisible();
  await expect(bob.page.getByRole('alert')).toHaveText('A moderator moved you to Quiet room');
  await expect(bob.page.locator('.voice-status strong')).toHaveText('Connected');
  await expect(ada.page.locator('.people li')).toHaveCount(2);
  await joinVoice(cem.page, 'Quiet room');
  await expectNewSound(cem.page, 1);
  await expect(cem.page.getByLabel(`${bob.name}'s camera`)).toBeVisible();

  // Also from outside of the call.
  await ada.page.getByRole('button', { name: 'Quiet room', exact: true }).click();
  dialog = await options(ada.page, bob.name);
  await expect(dialog.getByLabel('Volume')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(bob.page.locator('.voice-status')).toHaveCount(0);
  await expect(bob.page.getByRole('alert')).toHaveText('A moderator disconnected you from the call');
  await expect(cem.page.locator('.people li')).toHaveCount(1);

  // Others may only if they are allowed to, and never to the owner.
  const [adaId, bobId, cemId] = await Promise.all([idOf(ada), idOf(bob), idOf(cem)]);
  const calls = `/api/guilds/${guild}/calls`;
  const byBob = bob.context.request;
  for (const attempt of [
    () => byBob.delete(`${calls}/${cemId}`),
    () => byBob.put(`${calls}/${cemId}/mute`),
    () => byBob.put(`${calls}/${cemId}/channel`, { data: { channel_id: quiet.id } }),
  ]) {
    expect((await attempt()).status()).toBe(403);
  }
  const everyone = ['voice', 'manage_calls'];
  const helpers = await (await request.post(`/api/guilds/${guild}/groups`, { data: { name: 'Helpers', permissions: everyone } })).json();
  await request.put(`/api/guilds/${guild}/groups/${helpers.id}/members/${bobId}`);
  expect((await byBob.put(`${calls}/${adaId}/mute`)).status()).toBe(403);
  expect((await byBob.put(`${calls}/${cemId}/channel`, { data: { channel_id: closed.id } })).status()).toBe(404);
  expect((await byBob.delete(`${calls}/${cemId}`)).status()).toBe(204);
  await expect(cem.page.locator('.voice-status')).toHaveCount(0);
  expect((await byBob.delete(`${calls}/${cemId}`)).status()).toBe(404);
  const log = await (await request.get(`/api/guilds/${guild}/log`)).json();
  const done = log.entries.map((e: any) => e.what).filter((what: string) => what.includes(bob.name));
  expect(done.slice(1)).toEqual([
    `disconnected ${bob.name} from a call`,
    `moved ${bob.name} to the call in Quiet room`,
    `let ${bob.name} speak in calls again`,
    `muted ${bob.name} in calls`,
  ]);
  // The refused move is in the console of whoever tried it.
  expect([...ada.errors, ...bob.errors, ...cem.errors].filter((e) => !e.includes('403'))).toEqual([]);
});

test('calling someone rings until they answer or decline', async ({ browser }) => {
  test.setTimeout(120_000);
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await openChat(ada.page, bob.name);
  await ada.page.getByRole('button', { name: 'Call', exact: true }).click();
  await expect(ada.page.getByRole('status').filter({ hasText: `Calling ${bob.name}…` })).toBeVisible();
  const incoming = bob.page.getByRole('alertdialog', { name: `${ada.name} is calling` });
  await expect(incoming).toBeVisible();
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/incoming.png` });
  // Opening the app during a call shows it too.
  await bob.page.reload();
  await expect(incoming).toBeVisible();
  await incoming.getByRole('button', { name: 'Answer' }).click();
  await expect(incoming).toBeHidden();
  await expect(bob.page.getByRole('heading', { name: ada.name })).toBeVisible();
  for (const u of [ada, bob]) {
    await expect(u.page.locator('.people li')).toHaveCount(2);
    await expectNewSound(u.page, 1);
  }
  await expect(ada.page.getByText(/^Calling/)).toHaveCount(0);

  // Writing goes on next to it, and pictures fit.
  await say(bob.page, 'during the call');
  await expect(message(ada.page, 'during the call')).toBeVisible();
  await ada.page.getByRole('main').getByRole('button', { name: 'Turn camera on' }).click();
  await expect(bob.page.getByLabel(`${ada.name}'s camera`)).toBeVisible();
  if (process.env.SHOTS) {
    await bob.page.waitForTimeout(500);
    await bob.page.screenshot({ path: `${process.env.SHOTS}/direct-call.png` });
    await bob.page.setViewportSize({ width: 390, height: 780 });
    await bob.page.waitForTimeout(500);
    await bob.page.screenshot({ path: `${process.env.SHOTS}/direct-call-phone.png` });
    await bob.page.setViewportSize({ width: 1280, height: 720 });
  }
  for (const u of [bob, ada]) {
    await u.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  }
  await expect(ada.page.locator('.people li')).toHaveCount(0);
  await ada.page.waitForTimeout(5000); // Until the server is sure that it is over.
  await expect(ada.page.getByText('Missed call')).toHaveCount(0);

  await ada.page.getByRole('button', { name: 'Call', exact: true }).click();
  await incoming.getByRole('button', { name: 'Decline' }).click();
  await expect(ada.page.getByRole('alert')).toHaveText(`${bob.name} declined the call`);
  await ada.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await ada.page.waitForTimeout(5000);
  await expect(ada.page.getByText('Missed call')).toHaveCount(0);

  // Giving up stops the ringing and leaves a message.
  await ada.page.getByRole('button', { name: 'Call', exact: true }).click();
  await expect(incoming).toBeVisible();
  await ada.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await expect(incoming).toBeHidden();
  await expect(message(bob.page, '📞 Missed call')).toContainText(ada.name);

  // Whoever does not want to be disturbed only gets the message.
  await bob.context.request.put('/api/me/quiet', { data: { until: Date.now() + 600_000, hours: null } });
  await ada.page.getByRole('button', { name: 'Call', exact: true }).click();
  await ada.page.waitForTimeout(1500);
  await expect(incoming).toHaveCount(0);
  await ada.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await expect(bob.page.getByText('📞 Missed call')).toHaveCount(2);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('the app for Windows and Macs gets notifications from the page', async ({ browser }) => {
  const ada = await newUser(browser, 'ada');
  const context = await browser.newContext();
  contexts.push(context);
  // Does what the app does around the page.
  await context.addInitScript(() => {
    const w = window as any;
    w.received = [];
    w.openCommsApp = {
      postMessage: (text: string) => w.received.push(JSON.parse(text)),
      listen: (receive: (text: string) => void) => (w.tell = (m: object) => receive(JSON.stringify(m))),
    };
  });
  const page = await context.newPage();
  const received = (type: string) =>
    page.evaluate((type) => (window as any).received.filter((m: any) => m.type === type), type);
  const invite = await newInvite(browser);
  await context.request.post('/api/register', { data: { name: `bob-${unique()}`, password: PASSWORD, invite } });
  await page.goto('/');
  // Unlike in browsers, they are on from the start.
  await expect(page.getByRole('button', { name: 'Notification settings' })).toBeVisible();

  const channels = await (await ada.context.request.get('/api/channels')).json();
  const general = channels.find((c: any) => c.name === 'general').id;
  const write = (body: string) => ada.context.request.post(`/api/channels/${general}/messages`, { data: { body } });
  await write(`on screen ${unique()}`);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(500);
  const text = `in the background ${unique()}`;
  await write(text);
  await expect.poll(async () => (await received('notify')).map((m: any) => m.body)).toEqual([text]);

  // Turned off, they stay off.
  await page.getByRole('button', { name: 'Notification settings' }).click();
  await page.getByRole('button', { name: 'Turn off notifications' }).click();
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible();
});

test('the app for Android can ring, hang up and turn on notifications', async ({ browser }) => {
  test.setTimeout(120_000);
  const ada = await newUser(browser, 'ada');
  const agent = 'Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile Safari/537.36 OpenComms/1.1';
  const context = await browser.newContext({ userAgent: agent });
  contexts.push(context);
  // Does what the app does around the page.
  await context.addInitScript(() => {
    const w = window as any;
    w.received = [];
    w.openCommsApp = {
      onmessage: null,
      postMessage(text: string) {
        const message = JSON.parse(text);
        w.received.push(message);
        if (message.type !== 'subscribe') return;
        const bytes = (n: number) => btoa('x'.repeat(n)).replace(/=/g, '');
        const keys = { p256dh: bytes(65), auth: bytes(16) };
        const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/none', keys };
        w.tell({ type: 'subscribed', subscription });
      },
    };
    w.tell = (message: object) => w.openCommsApp.onmessage({ data: JSON.stringify(message) });
  });
  const phone = await context.newPage();
  const received = (type: string) =>
    phone.evaluate((type) => (window as any).received.filter((m: any) => new RegExp(`^${type}$`).test(m.type)), type);
  const tell = (message: object) => phone.evaluate((m) => (window as any).tell(m), message);
  const name = `bob-${unique()}`;
  const invite = await newInvite(browser);
  await context.request.post('/api/register', { data: { name, password: PASSWORD, invite } });
  await phone.goto('/');
  await expect.poll(() => received('ready')).toHaveLength(1);
  expect((await received('theme'))[0].color).toMatch(/^rgb/);

  await phone.getByRole('button', { name: 'Turn on notifications' }).click();
  await phone.getByRole('dialog', { name: 'Notifications' }).getByRole('button', { name: 'Done' }).click();
  await expect(phone.getByRole('button', { name: 'Notification settings' })).toBeVisible();
  const refused = await context.request.put('/api/push', { data: { endpoint: 'https://example.com', keys: {} } });
  expect(refused.status()).toBeGreaterThanOrEqual(400);

  await openChat(ada.page, name);
  const call = ada.page.getByRole('button', { name: 'Call', exact: true });
  await call.click();
  await expect(phone.getByRole('alertdialog', { name: `${ada.name} is calling` })).toBeVisible();
  const channels = await (await context.request.get('/api/channels')).json();
  const { id } = channels.find((c: any) => c.kind === 'direct');
  expect((await context.request.delete(`/api/channels/${id}/ring`)).status()).toBe(204);
  await expect(phone.getByRole('alertdialog')).toHaveCount(0);
  await expect(ada.page.getByText(`${name} declined`)).toBeVisible();
  await ada.page.getByRole('button', { name: /^Leave/ }).first().click();

  // The server waits this long for a caller to come back before it is a new call.
  await ada.page.waitForTimeout(6000);
  await call.click();
  await expect(phone.getByRole('alertdialog')).toBeVisible();
  await tell({ type: 'answer', channel: id });
  await expect(phone.locator('.voice-status strong')).toHaveText('Connected');
  await expect.poll(() => received('call')).toEqual([
    { type: 'call', name: ada.name, microphone: true, earpiece: false },
  ]);
  await tell({ type: 'hang_up' });
  await expect(phone.locator('.voice-status')).toHaveCount(0);
  // Ending a call that has only just started could make Android end the whole app.
  const calls = async () => (await received('call(_ended)?')).map((m: any) => m.type);
  await expect.poll(calls).toEqual(['call_ended', 'call', 'call_ended']);
  await tell({ type: 'open', channel: channels.find((c: any) => c.name === 'general').id });
  await expect(phone.getByRole('heading', { name: 'general' })).toBeVisible();
});

test('the app for iPhones offers no notifications, and does not ask to install itself', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OpenComms/1.0',
  });
  contexts.push(context);
  await context.addInitScript(() => {
    Object.assign(navigator, { standalone: false });
    const w = window as any;
    w.received = [];
    w.openCommsApp = { onmessage: null, postMessage: (text: string) => w.received.push(JSON.parse(text)) };
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const name = `ada-${unique()}`;
  await context.request.post('/api/register', { data: { name, password: PASSWORD, invite: await newInvite(browser) } });
  await page.goto('/');
  await joinVoice(page);
  const call = { type: 'call', name: 'Lounge', microphone: true, earpiece: false };
  await expect.poll(() => page.evaluate(() => (window as any).received)).toContainEqual(call);
  await expect(page.getByRole('button', { name: /notification/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /install/i })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a guild has sounds that everyone in a call hears', async ({ browser }) => {
  const { people, guild, name } = await newCrew(browser, 'ada', 'bob', 'cem');
  const [ada, bob, cem] = people as [Person, Person, Person];
  /** A tone, in stereo, as a file. */
  const tone = async (seconds: number) => {
    const rate = 8000;
    const data = Buffer.alloc(44 + rate * seconds * 4);
    data.write('RIFF', 0);
    data.writeUInt32LE(data.length - 8, 4);
    data.write('WAVEfmt ', 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(2, 22);
    data.writeUInt32LE(rate, 24);
    data.writeUInt32LE(rate * 4, 28);
    data.writeUInt16LE(4, 32);
    data.writeUInt16LE(16, 34);
    data.write('data', 36);
    data.writeUInt32LE(data.length - 44, 40);
    for (let i = 0; i < rate * seconds * 2; i++) {
      data.writeInt16LE(Math.round(Math.sin((i >> 1) / 3) * 30_000), 44 + i * 2);
    }
    return { name: 'Air horn.wav', mimeType: 'audio/wav', buffer: data };
  };
  const window = ada.page.getByRole('dialog', { name: 'Guild' });
  await ada.page.getByRole('button', { name: `Guild: ${name}` }).click();
  const file = window.getByLabel('File for a new sound');
  await file.setInputFiles(await tone(11));
  await window.getByRole('button', { name: 'Add sound' }).click();
  await expect(window.getByRole('alert')).toHaveText('Sounds can be up to 10 seconds long');
  await file.setInputFiles(await tone(9));
  await expect(window.getByLabel('Name of the new sound')).toHaveValue('Air horn');
  await window.getByRole('button', { name: 'Add sound' }).click();
  await expect(window.locator('.sound-list li')).toHaveText(['Air horn']);
  if (process.env.SHOTS) {
    await window.locator('.sound-list').scrollIntoViewIfNeeded();
    await ada.page.screenshot({ path: `${process.env.SHOTS}/sounds-guild.png` });
  }
  await window.getByRole('button', { name: 'Close' }).click();

  for (const u of [ada, bob]) await joinVoice(u.page);
  // Without microphones, only the sound is left to hear.
  for (const u of [ada, bob]) await u.page.getByRole('main').getByRole('button', { name: 'Mute', exact: true }).click();
  await bob.page.waitForTimeout(1000);
  expect(await loudness(bob.page)).toBeLessThan(0.01);
  await ada.page.getByRole('main').getByRole('button', { name: 'Soundboard' }).click();
  const board = ada.page.getByRole('dialog', { name: 'Soundboard' });
  if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/soundboard.png` });
  await board.getByRole('button', { name: 'Air horn' }).click();
  await expect(speakerOf(bob.page, ada.name).locator('.played')).toHaveText('🔊 Air horn');
  if (process.env.SHOTS) await bob.page.screenshot({ path: `${process.env.SHOTS}/played.png` });
  // Browsers can take a moment to start playing.
  await Promise.all(
    [ada, bob].map((u) => expect.poll(() => loudness(u.page)).toBeGreaterThan(0.5)),
  );
  await expect(speakerOf(bob.page, ada.name).locator('.played')).toHaveCount(0);

  // Only for us, quieter or not at all. This starts once the first one is over.
  await expect.poll(() => loudness(bob.page)).toBeLessThan(0.01);
  await bob.page.getByRole('main').getByRole('button', { name: 'Soundboard' }).click();
  await slide(bob.page.getByRole('dialog', { name: 'Soundboard' }), 'Volume of all sounds', 0);
  await board.getByRole('button', { name: 'Air horn' }).click();
  await expect(speakerOf(bob.page, ada.name).locator('.played')).toBeVisible();
  expect(await loudness(bob.page)).toBeLessThan(0.01);

  // Only those who may can change them.
  const base = `/api/guilds/${guild}/sounds`;
  const data = (await tone(1)).buffer;
  const add = async (who: Person, title: string, body = data) =>
    (await who.context.request.post(`${base}?name=${title}`, { data: body })).status();
  expect(await add(cem, 'mine')).toBe(403);
  expect(await add(ada, 'AIR%20horn')).toBe(409);
  expect(await add(ada, 'text', Buffer.from('<svg/>'))).toBe(400);
  expect(await add(ada, 'long', Buffer.concat([data, Buffer.alloc(700_000)]))).toBe(413);
  const [{ sounds: [horn] }] = (await (await ada.context.request.get('/api/guilds')).json()).filter((g: any) => g.id === guild);
  expect((await cem.context.request.delete(`${base}/${horn.id}`)).status()).toBe(403);
  expect((await ada.context.request.delete(`${base}/${horn.id}`)).status()).toBe(204);
  expect((await ada.context.request.get(`/api/sounds/${horn.id}`)).status()).toBe(404);
  await expect(board.getByText('There are no sounds yet.')).toBeVisible();
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('a shared screen reaches others, with sound, also when they join later', async ({ browser }) => {
  const [ada, bob, cem] = await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)));
  await joinVoice(ada!.page);
  await joinVoice(bob!.page);

  const picture = async (page: Page) =>
    page.getByLabel(`${ada!.name}'s screen`).evaluate((video: HTMLVideoElement) => {
      const canvas = document.createElement('canvas');
      const draw = canvas.getContext('2d')!;
      draw.drawImage(video, 0, 0, 1, 1, 0, 0, 1, 1);
      draw.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1);
      const [r, g, b] = draw.getImageData(0, 0, 1, 1).data;
      return g! > 120 && r! < 80 && b! < 80 ? 'green' : `rgb ${r} ${g} ${b}`;
    });

  // Twice, because starting again reuses the same connection.
  for (let round = 0; round < 2; round++) {
    await ada!.page.getByRole('main').getByRole('button', { name: 'Share screen' }).click();
    await expect(ada!.page.getByLabel('Your screen')).toBeVisible();
    await expect.poll(() => picture(bob!.page)).toBe('green');
    await expectNewSound(bob!.page, 2);
    if (round === 0) {
      await ada!.page.getByRole('main').getByRole('button', { name: 'Stop sharing' }).click();
      await expect(bob!.page.locator('video')).toHaveCount(0);
    }
  }
  await joinVoice(cem!.page);
  await expect.poll(() => picture(cem!.page)).toBe('green');
  expect([...ada!.errors, ...bob!.errors, ...cem!.errors]).toEqual([]);
});

test('cameras reach others in the call, next to a shared screen', async ({ browser }) => {
  const [ada, bob, cem] = (await Promise.all(['ada', 'bob', 'cem'].map((n) => newUser(browser, n)))) as [
    Person,
    Person,
    Person,
  ];
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  const controls = ada.page.getByRole('main');
  /** How far a video has played, which only moves on when pictures arrive. */
  const plays = async (page: Page, label: string) => {
    const video = page.getByLabel(label, { exact: true });
    const frames = () =>
      video.evaluate((v: HTMLVideoElement) => (v.videoWidth ? v.getVideoPlaybackQuality().totalVideoFrames : 0));
    await expect.poll(frames).toBeGreaterThan(0);
    const before = await frames();
    await expect.poll(frames).toBeGreaterThan(before + 10);
  };

  // Twice, because starting again reuses the same connection.
  for (let round = 0; round < 2; round++) {
    await controls.getByRole('button', { name: 'Turn camera on' }).click();
    await plays(ada.page, 'Your camera');
    await plays(bob.page, `${ada.name}'s camera`);
    if (round === 0) {
      await controls.getByRole('button', { name: 'Turn camera off' }).click();
      await expect(bob.page.locator('video')).toHaveCount(0);
      await expect(ada.page.locator('video')).toHaveCount(0);
    }
  }
  await expectNewSound(bob.page, 1);

  // Both ways, for someone who joins later, and together with a screen.
  await bob.page.getByRole('main').getByRole('button', { name: 'Turn camera on' }).click();
  await plays(ada.page, `${bob.name}'s camera`);
  await ada.page.getByRole('main').getByRole('button', { name: 'Share screen' }).click();
  await joinVoice(cem.page);
  await plays(cem.page, `${ada.name}'s camera`);
  await plays(cem.page, `${bob.name}'s camera`);
  await plays(cem.page, `${ada.name}'s screen`);
  await expectNewSound(cem.page, 3);
  if (process.env.SHOTS) {
    await cem.page.screenshot({ path: `${process.env.SHOTS}/cameras.png` });
    await cem.page.setViewportSize({ width: 390, height: 780 });
    await cem.page.waitForTimeout(500);
    await cem.page.screenshot({ path: `${process.env.SHOTS}/cameras-phone.png` });
  }
  const sideways = await cem.page.locator('.voice').evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(sideways).toBe(0);

  // The camera is off once the call is over.
  await controls.getByRole('button', { name: 'Leave voice' }).click();
  await expect(cem.page.locator('video')).toHaveCount(1);
  await joinVoice(ada.page);
  await expect(controls.getByRole('button', { name: 'Turn camera on' })).toBeVisible();
  expect([...ada.errors, ...bob.errors, ...cem.errors]).toEqual([]);
});

test('an app from before there was video still works in a call with it', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  // What the older app sends has no place for a camera.
  await bob.page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      const message = JSON.parse(data as string);
      if (message.type === 'voice_join') delete message.mids.camera;
      if (message.type === 'voice_update') delete message.camera;
      send.call(this, JSON.stringify(message));
    };
  });
  await bob.page.reload();
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  await ada.page.getByRole('main').getByRole('button', { name: 'Turn camera on' }).click();
  await expect(bob.page.locator('.people li', { hasText: ada.name }).locator('.flags .icon')).toBeVisible();
  await bob.page.waitForTimeout(1000);
  await expectNewSound(bob.page, 1);
  await expect(bob.page.locator('video')).toHaveCount(0);
  const kinds = await bob.page.evaluate(() =>
    (window as any).connections
      .at(-1)
      .getReceivers()
      .map((r: RTCRtpReceiver) => r.track.kind),
  );
  expect(kinds).toEqual(['audio']);
});

test('a tall phone screen fits the page on a desktop and on a phone', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  await ada.page.evaluate(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 590, height: 1280 });
      const draw = canvas.getContext('2d')!;
      let n = 0;
      setInterval(() => {
        draw.fillStyle = n++ % 2 ? '#00c000' : '#00a000';
        draw.fillRect(0, 0, 590, 1280);
      }, 50);
      return canvas.captureStream(20);
    };
  });
  await ada.page.getByRole('main').getByRole('button', { name: 'Share screen' }).click();

  const views = [
    { page: ada.page, video: ada.page.getByLabel('Your screen') },
    { page: bob.page, video: bob.page.getByLabel(`${ada.name}'s screen`) },
  ];
  for (const { page, video } of views) {
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoHeight > v.videoWidth))
      .toBe(true);
    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 390, height: 664 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(video).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByRole('main').getByRole('button', { name: /Share screen|Stop sharing/ }),
      ).toBeInViewport({ ratio: 1 });
      const overflow = await page
        .locator('.voice')
        .evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]);
      expect(overflow).toEqual([0, 0]);
      if (process.env.SHOTS) {
        const who = page === ada.page ? 'own' : 'other';
        await page.screenshot({ path: `${process.env.SHOTS}/${who}-${viewport.width}.png` });
      }
    }
  }
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('voice and messages recover from a lost connection', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await joinVoice(ada.page);
  await joinVoice(bob.page);
  await ada.page.evaluate(() => {
    // Cut every media connection without telling the app, as a network change would.
    for (const pc of (window as any).connections as RTCPeerConnection[]) {
      if (pc.connectionState === 'closed') continue;
      Object.defineProperty(pc, 'connectionState', { value: 'failed' });
      pc.dispatchEvent(new Event('connectionstatechange'));
    }
  });
  await expect(ada.page.locator('.voice-status strong')).toHaveText('Reconnecting…');
  await expect(ada.page.locator('.voice-status strong')).toHaveText('Connected');
  await expectNewSound(bob.page, 1);
  await expectNewSound(ada.page, 1);
  await expect(bob.page.locator('.people li')).toHaveCount(2);
});

// Real phones cannot be tested here. These two check our side against what the phones offer.
test('an iPhone can move the call to the earpiece and back', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await ada.context.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    navigator.mediaDevices.enumerateDevices = async () =>
      ['default', 'Speaker', 'Receiver'].map(
        (label) => ({ kind: 'audiooutput', deviceId: label, label }) as MediaDeviceInfo,
      );
    HTMLMediaElement.prototype.setSinkId = async function (id: string) {
      this.dataset.sink = id;
    };
  });
  await ada.page.reload();
  await joinVoice(bob.page);
  await joinVoice(ada.page);
  const choose = async (name: string) => {
    await ada.page.getByRole('main').getByRole('button', { name: 'Sound output' }).click();
    if (process.env.SHOTS) await ada.page.screenshot({ path: `${process.env.SHOTS}/output.png` });
    await ada.page.getByRole('dialog').getByRole('button', { name }).click();
    await expect(ada.page.getByRole('dialog')).toBeHidden();
  };
  /** The outputs with sound on them, measured on what the audio elements really play. */
  const playing = () =>
    ada.page.evaluate(async () => {
      const context = new AudioContext();
      const active = new Set<string>();
      const probes = [...document.querySelectorAll('audio')]
        .filter((el) => !el.paused && !el.muted && el.srcObject)
        .map((el) => {
          const analyser = context.createAnalyser();
          context.createMediaStreamSource(el.srcObject as MediaStream).connect(analyser);
          return { sink: el.dataset.sink ?? 'automatic', analyser };
        });
      // The test microphone beeps once per second.
      for (let i = 0; i < 40; i++) {
        await new Promise((done) => setTimeout(done, 50));
        for (const { sink, analyser } of probes) {
          const samples = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(samples);
          if (samples.some((v) => Math.abs(v) > 0.01)) active.add(sink);
        }
      }
      await context.close();
      return [...active];
    });

  await expect.poll(playing).toEqual(['automatic']);
  await choose('Phone (earpiece)');
  await expect.poll(playing).toEqual(['Receiver']);

  // The choice also covers people who come later, and the next call.
  await bob.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await expect.poll(playing).toEqual([]);
  await joinVoice(bob.page);
  await expect.poll(playing).toEqual(['Receiver']);
  await ada.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await joinVoice(ada.page);
  await expect.poll(playing).toEqual(['Receiver']);

  await choose('Speaker');
  await expect.poll(playing).toEqual(['Speaker']);
  await choose('Automatic');
  await expect.poll(playing).toEqual(['automatic']);
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

test('an Android phone can move the call to the earpiece and back', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await ada.context.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Linux; Android 16' });
    // Chrome's test microphones, under the names that Chrome uses on Android.
    const original = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    navigator.mediaDevices.enumerateDevices = async () => {
      const names = ['Speakerphone', 'Headset earpiece'];
      return (await original())
        .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default')
        .map((d) => ({ kind: d.kind, deviceId: d.deviceId, label: names.shift() }) as MediaDeviceInfo);
    };
  });
  await ada.page.reload();
  await joinVoice(bob.page);
  await joinVoice(ada.page);
  const choose = async (name: string) => {
    await ada.page.getByRole('main').getByRole('button', { name: 'Sound output' }).click();
    await ada.page.getByRole('dialog').getByRole('button', { name }).click();
  };
  const microphone = () =>
    ada.page.evaluate(async () => {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const open = ((window as any).connections as RTCPeerConnection[])
        .filter((pc) => pc.connectionState !== 'closed')
        .flatMap((pc) => pc.getSenders())
        .map((s) => s.track)
        .find((t) => t?.kind === 'audio');
      const id = open?.getSettings().deviceId;
      return { on: open?.enabled, name: devices.find((d) => d.deviceId === id)?.label ?? 'default' };
    });

  await choose('Phone (earpiece)');
  await expect.poll(microphone).toEqual({ on: true, name: 'Headset earpiece' });
  await expectNewSound(bob.page, 1);

  // Changing it must not turn on a muted microphone.
  await ada.page.getByRole('main').getByRole('button', { name: 'Mute' }).click();
  await choose('Speaker');
  await expect.poll(microphone).toEqual({ on: false, name: 'Speakerphone' });
  expect([...ada.errors, ...bob.errors]).toEqual([]);
});

// Goes through Google's real push service, so it needs internet access.
test('a device gets notifications while the app is not on screen', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const bob = await newUser(browser, 'bob');
  await makeAdmin(bob);
  const invite = await newInvite(browser);
  // Chrome has no push in the private profiles that the other tests use.
  const context = await chromium.launchPersistentContext(info.outputPath('profile'), {
    channel: info.project.use.channel,
    baseURL: info.project.use.baseURL,
    permissions: ['notifications'],
  });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/#invite=${invite}`);
  await page.getByLabel('Name').fill(`ada-${unique()}`);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  const settings = page.getByRole('dialog', { name: 'Notifications' });
  await expect(page.getByRole('button', { name: 'general' })).toBeVisible();
  // A new browser profile first registers with Google, which can take longer than the app waits.
  await page.evaluate(async () => {
    const { key } = await (await fetch('/api/push')).json();
    const { pushManager } = await navigator.serviceWorker.ready;
    await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  });
  await page.getByRole('button', { name: 'Turn on notifications' }).click();
  const voiceJoins = settings.getByLabel('Also when someone joins a voice channel');
  await expect(voiceJoins).not.toBeChecked();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/notifications.png` });
  await settings.getByRole('button', { name: 'Done' }).click();
  await expect(settings).toBeHidden();
  // Without errors, browsers offer to install the app.
  const devtools = await context.newCDPSession(page);
  expect(await devtools.send('Page.getInstallabilityErrors')).toEqual({ installabilityErrors: [] });

  const name = `news-${unique()}`;
  const guild_id = await firstGuild(bob.context);
  const made = await bob.context.request.post('/api/channels', { data: { guild_id, name, kind: 'text' } });
  const { id } = await made.json();
  const post = (body: string) =>
    bob.context.request.post(`/api/channels/${id}/messages`, { data: { body } });
  const shown = () =>
    page.evaluate(async () => {
      const worker = await navigator.serviceWorker.ready;
      return (await worker.getNotifications()).map((n) => `${n.title}: ${n.body}`);
    });

  await post('on screen');
  await expect(page.getByRole('button', { name })).toHaveClass(/unread/);
  await page.waitForTimeout(3000);
  expect(await shown()).toEqual([]);

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(500);
  // Only people in the guild get to know.
  const other = await (await bob.context.request.post('/api/guilds', { data: { name: 'Other' } })).json();
  const all = await (await bob.context.request.get('/api/channels')).json();
  const secret = all.find((c: any) => c.guild_id === other.id && c.kind === 'text').id;
  await bob.context.request.post(`/api/channels/${secret}/messages`, { data: { body: 'secret' } });
  await page.waitForTimeout(3000);
  expect(await shown()).toEqual([]);
  await post('in the background');
  await expect.poll(shown).toEqual([`${bob.name} in #${name} · Open Comms: in the background`]);

  // A click opens the channel.
  await context.serviceWorkers()[0]!.evaluate(async () => {
    const worker = globalThis as any;
    const [notification] = await worker.registration.getNotifications();
    worker.dispatchEvent(new worker.NotificationEvent('notificationclick', { notification }));
  });
  await expect(page.getByRole('heading', { name })).toBeVisible();
  expect(await shown()).toEqual([]);

  // A channel can be limited to what is meant for this person, or be silent.
  await page.goto('/');
  await expect(page.getByRole('heading', { name })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const me = (await (await context.request.get('/api/me')).json()).name;
  const level = (level: string) =>
    context.request.put(`/api/channels/${id}/notifications`, { data: { level } });
  expect((await level('mentions')).status()).toBe(204);
  await post('for nobody');
  await post(`for @${me}!`);
  await expect.poll(shown).toEqual([`${bob.name} mentioned you in #${name} · Open Comms: for @${me}!`]);
  await page.evaluate(async () => {
    const worker = await navigator.serviceWorker.ready;
    (await worker.getNotifications()).forEach((n) => n.close());
  });
  expect((await level('none')).status()).toBe(204);
  await post(`again for @${me}`);
  await page.waitForTimeout(3000);
  expect(await shown()).toEqual([]);

  // People joining voice channels are only announced to devices that ask for it.
  const [quiet, loud] = [`quiet-${unique()}`, `loud-${unique()}`];
  for (const name of [quiet, loud]) {
    await bob.context.request.post('/api/channels', { data: { guild_id, name, kind: 'voice' } });
  }
  await joinVoice(bob.page, quiet);
  await page.waitForTimeout(3000);
  expect(await shown()).toEqual([]);

  await page.getByRole('button', { name: 'Notification settings' }).click();
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/push') && r.request().method() === 'PUT');
  await voiceJoins.check();
  expect((await saved).status()).toBe(204);
  await settings.getByRole('button', { name: 'Done' }).click();
  await joinVoice(bob.page, loud);
  await expect.poll(shown).toEqual([`${bob.name} joined ${loud} · Open Comms: Nobody else is there yet`]);

  // Not again when the connection was lost, or when coming back soon.
  const clear = () =>
    page.evaluate(async () => {
      const worker = await navigator.serviceWorker.ready;
      (await worker.getNotifications()).forEach((n) => n.close());
    });
  await clear();
  await bob.page.evaluate(() => {
    for (const pc of (window as any).connections as RTCPeerConnection[]) {
      if (pc.connectionState === 'closed') continue;
      Object.defineProperty(pc, 'connectionState', { value: 'failed' });
      pc.dispatchEvent(new Event('connectionstatechange'));
    }
  });
  await expect(bob.page.locator('.voice-status strong')).toHaveText('Reconnecting…');
  await expect(bob.page.locator('.voice-status strong')).toHaveText('Connected');
  await bob.page.getByRole('main').getByRole('button', { name: 'Leave voice' }).click();
  await joinVoice(bob.page, loud);
  await page.waitForTimeout(3000);
  expect(await shown()).toEqual([]);

  // The next one hears who is there already. The choice survives opening the app again.
  await page.reload();
  await page.getByRole('button', { name: 'Notification settings' }).click();
  await expect(voiceJoins).toBeChecked();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(500);
  const cem = await newUser(browser, 'cem');
  await joinVoice(cem.page, loud);
  await expect.poll(shown).toEqual([`${cem.name} joined ${loud} · Open Comms: Also there: ${bob.name}`]);
  await clear();
  await settings.getByRole('button', { name: 'Turn off notifications' }).click();
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible();
});

test('an iPhone is told to add the app to the Home Screen first', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  contexts.push(context);
  // What Safari on an iPhone looks like to the app.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: false });
    delete (window as any).Notification;
  });
  const page = await context.newPage();
  await page.goto(`/#invite=${await newInvite(browser)}`);
  await page.getByLabel('Name').fill(`phone-${unique()}`);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('button', { name: 'Channels' }).click();
  await page.getByRole('button', { name: 'Turn on notifications' }).click();
  await expect(page.getByRole('dialog')).toContainText('Add to your Home Screen');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/iphone.png` });
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/iphone-menu.png` });
});

test('works on a phone-sized touch screen', async ({ browser }) => {
  const { page } = await newUserOnPhone(browser);
  const id = unique();
  await page.getByRole('textbox', { name: /^Message #/ }).fill(`from my phone ${id}`);
  await page.getByRole('button', { name: 'Send' }).tap();
  await expect(page.getByText(`from my phone ${id}`)).toBeVisible();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Channels' }).tap();
  // Choosing a guild only lists its channels.
  await page.getByRole('button', { name: 'Add a guild' }).tap();
  await page.getByRole('dialog').getByLabel('Guild name').fill(`Pocket ${id}`);
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).tap();
  await expect(page.getByRole('button', { name: `Guild: Pocket ${id}` })).toBeInViewport();
  await page.getByRole('button', { name: 'Open Comms', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'Guild: Open Comms' })).toBeInViewport();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/phone-menu.png` });
  await page.getByRole('button', { name: 'Lounge' }).tap();
  await expect(page.getByRole('button', { name: 'Guild: Open Comms' })).not.toBeInViewport();
  const join = page.getByRole('button', { name: 'Join voice' });
  // A tap alone is not enough, so that nobody joins by accident.
  await join.tap();
  await expect(join).toHaveText('Hold, or tap again');
  await join.tap();
  await expect(page.getByRole('main').getByRole('button', { name: 'Leave voice' })).toBeInViewport();
});

test('the history of a guild is not new to those who join it', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  const name = `Old ${unique()}`;
  const guild = await createGuild(ada, name);
  // Ids only tell seconds apart.
  await ada.page.waitForTimeout(1100);
  await say(ada.page, '@everyone long ago');
  await expect(message(ada.page, '@everyone long ago')).toBeVisible();
  const invite = await inviteTo(ada.context, guild);
  expect((await bob.context.request.post('/api/guilds/join', { data: { invite } })).status()).toBe(200);
  const button = bob.page.getByRole('navigation', { name: 'Guilds' }).getByRole('button', { name });
  await expect(button).toBeVisible();
  const news = async () => {
    const all = await (await bob.context.request.get('/api/channels')).json();
    return all.filter((c: any) => c.guild_id === guild).map((c: any) => c.news + c.pings);
  };
  expect((await news()).every((n: number) => n === 0)).toBe(true);
  await say(ada.page, '@everyone just now');
  await expect(button).toContainText('1');
});

test('a message has a limit of different reactions', async ({ browser }) => {
  const ada = await newUser(browser, 'ada');
  const channels = await (await ada.context.request.get('/api/channels')).json();
  const { id: channel } = channels.find((c: any) => c.name === 'general');
  const post = await ada.context.request.post(`/api/channels/${channel}/messages`, { data: { body: 'react' } });
  const { id } = await post.json();
  const url = (n: number) =>
    `/api/messages/${id}/reactions/${encodeURIComponent(String.fromCodePoint(0x1f400 + n))}`;
  const react = async (n: number) => (await ada.context.request.put(url(n))).status();
  const all = await Promise.all(Array.from({ length: 25 }, (_, n) => react(n)));
  expect(all.filter((status) => status === 204)).toHaveLength(20);
  const taken = all.indexOf(204);
  const refused = all.indexOf(400);
  // Those that are there can still be joined, and taking one back makes room.
  expect(await react(taken)).toBe(204);
  expect((await ada.context.request.delete(url(taken))).status()).toBe(204);
  expect(await react(refused)).toBe(204);
  expect(await react(taken)).toBe(400);
});

test('deleting a message that is new takes it out of the count', async ({ browser }) => {
  const [ada, bob] = await Promise.all([newUser(browser, 'ada'), newUser(browser, 'bob')]);
  await openChat(ada.page, bob.name);
  const count = bob.page.getByRole('button', { name: 'Direct messages' });
  for (const text of ['one', 'two', 'three']) await say(ada.page, text);
  await expect(count).toContainText('3');
  ada.page.on('dialog', (d) => d.accept());
  await act(ada.page, 'two', 'Delete');
  await expect(count).toContainText('2');
});

test('the app is sent compressed, and its parts are kept by browsers', async ({ browser }) => {
  const context = await browser.newContext();
  contexts.push(context);
  const start = await context.request.get('/');
  expect(start.headers()['cache-control']).toBe('no-cache');
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(await start.text())![1]!;
  const loaded = await context.request.get(script, { headers: { 'accept-encoding': 'gzip' } });
  expect(loaded.headers()['content-encoding']).toBe('gzip');
  expect(loaded.headers()['content-type']).toContain('javascript');
  expect(loaded.headers()['cache-control']).toContain('immutable');
  // Not the page instead, which a browser would keep under this name.
  const gone = await context.request.get('/assets/gone.js');
  expect(gone.status()).toBe(404);
  expect(gone.headers()['cache-control']).toBeUndefined();
});

/** What a finger does on a phone. */
async function fingerOn(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  return {
    touch,
    async swipe(from: number, to: number, y = 300) {
      await touch('touchStart', { x: from, y });
      for (let i = 1; i <= 10; i++) {
        await touch('touchMove', { x: from + ((to - from) * i) / 10, y });
        await page.waitForTimeout(16);
      }
    },
  };
}

test('on a phone, channels lie on top of the list, and going back uncovers it', async ({ browser }) => {
  const { page, context } = await newUserOnPhone(browser);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const id = unique();
  const list = page.getByRole('navigation', { name: 'Channels' });
  const back = page.getByRole('main').getByRole('button', { name: 'Channels' });
  const channel = (name: string) => list.getByRole('button', { name, exact: true });
  const title = (name: string) => page.getByRole('main').getByRole('heading', { name, exact: true, level: 1 });

  // The list takes the whole screen, and is hidden below a channel.
  await expect(list).toBeHidden();
  await back.tap();
  await expect(list).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(0);
  expect(await page.locator('.sidebar').evaluate((el) => el.clientWidth)).toBe(390);

  // A channel comes from the right.
  const places = page.evaluate(async () => {
    const found: number[] = [];
    for (let i = 0; i < 40; i++) {
      await new Promise(requestAnimationFrame);
      found.push(document.querySelector('.channel-page')!.getBoundingClientRect().x);
    }
    return found;
  });
  await channel('general').tap();
  const moved = (await places).filter((x) => x > 0 && x < 390);
  expect(moved.length).toBeGreaterThan(3);
  expect(moved).toEqual([...moved].sort((a, b) => b - a));
  await expect(title('general')).toBeVisible();

  // The browser goes back step by step: first a window, then the channel.
  await page.getByRole('button', { name: 'More about this channel' }).tap();
  const more = page.getByRole('dialog', { name: 'More about this channel' });
  await expect(more).toBeVisible();
  await page.waitForTimeout(100);
  await page.goBack();
  await expect(more).toHaveCount(0);
  await page.getByRole('button', { name: 'More about this channel' }).tap();
  await more.getByRole('button', { name: 'Pinned messages' }).tap();
  await expect(page.getByRole('dialog', { name: 'Pinned messages' })).toBeVisible();
  await expect(more).toHaveCount(0);
  await page.waitForTimeout(100);
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(title('general')).toBeVisible();
  await page.goBack();
  await expect(list).toBeVisible();

  // And forward again, but not to windows that were closed.
  await page.goForward();
  await expect(title('general')).toBeVisible();
  await expect(list).toBeHidden();
  await page.goForward();
  await page.waitForTimeout(300);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(title('general')).toBeVisible();
  await back.tap();
  await expect(list).toBeVisible();

  // What was closed by hand needs no going back any more.
  await channel('Lounge').tap();
  await page.getByRole('button', { name: 'Search' }).tap();
  await page.getByRole('dialog', { name: 'Search' }).getByRole('button', { name: 'Back' }).tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state?.depth)).toBe(1);
  await page.goBack();
  await expect(list).toBeVisible();

  // The button of our app for Android.
  const press = () => page.evaluate(() => (window as any).openCommsBack());
  await channel('general').tap();
  expect(await press()).toBe(true);
  await expect(list).toBeVisible();
  expect(await press()).toBe(false);

  // A guild is only listed. What is new there stays new until a channel is opened.
  const guild = (await (await context.request.post('/api/guilds', { data: { name: `Quiet ${id}` } })).json()).id;
  const all = await (await context.request.get('/api/channels')).json();
  const text = all.find((c: any) => c.guild_id === guild && c.kind === 'text');
  const bob = await newUser(browser, 'bob');
  const invite = await inviteTo(context, guild);
  expect((await bob.context.request.post('/api/guilds/join', { data: { invite } })).status()).toBe(200);
  const written = await bob.context.request.post(`/api/channels/${text.id}/messages`, { data: { body: `psst ${id}` } });
  expect(written.status()).toBe(201);
  const news = async () => {
    const now = await (await context.request.get('/api/channels')).json();
    return now.find((c: any) => c.id === text.id).news;
  };
  await page.getByRole('button', { name: `Quiet ${id}`, exact: true }).tap();
  await expect(page.getByRole('button', { name: `Guild: Quiet ${id}` })).toBeVisible();
  await page.waitForTimeout(1000);
  expect(await news()).toBe(1);

  // From the inbox, going back leads there again.
  await page.getByRole('button', { name: 'Inbox', exact: true }).tap();
  await page.getByRole('main').getByText(`psst ${id}`).tap();
  await expect(title(text.name)).toBeVisible();
  await expect.poll(news).toBe(0);
  await page.getByRole('main').getByRole('button', { name: 'Inbox' }).tap();
  await expect(title('Inbox')).toBeVisible();
  await page.goBack();
  await expect(list).toBeVisible();
  await page.goForward();
  await expect(title('Inbox')).toBeVisible();
  await page.goForward();
  await expect(title(text.name)).toBeVisible();
  await page.goBack();
  await page.goBack();
  await expect(list).toBeVisible();

  // Opening the app again starts at the channel, with the list below it.
  await page.reload();
  await expect(title(text.name)).toBeVisible();
  await back.tap();
  await expect(page.getByRole('button', { name: `Guild: Quiet ${id}` })).toBeVisible();

  // When a channel goes away while it is open, no other one takes its place.
  await channel(text.name).tap();
  await expect(title(text.name)).toBeVisible();
  const spare = await context.request.post('/api/channels', { data: { guild_id: guild, name: 'spare', kind: 'text' } });
  expect(spare.ok()).toBe(true);
  expect((await context.request.delete(`/api/channels/${text.id}`)).status()).toBe(204);
  await expect(list).toBeVisible();
  await channel('spare').tap();
  await expect(title('spare')).toBeVisible();
  expect(errors).toEqual([]);
});

test('on a phone, pages follow a finger to the right', async ({ browser }) => {
  const { page, context } = await newUserOnPhone(browser);
  const list = page.getByRole('navigation', { name: 'Channels' });
  const { touch, swipe } = await fingerOn(page);
  const at = (selector: string) => page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().x));

  await expect(page.getByRole('textbox', { name: /^Message #/ })).toBeVisible();

  // Changing one's mind halfway.
  await swipe(60, 260);
  expect(await at('.channel-page')).toBe(190);
  await expect(list).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/swipe.png` });
  for (let x = 250; x >= 80; x -= 10) {
    await touch('touchMove', { x, y: 300 });
    await page.waitForTimeout(16);
  }
  await touch('touchEnd');
  await expect(list).toBeHidden();
  expect(await at('.channel-page')).toBe(0);

  // Up and down scrolls, and to the left is nothing.
  await swipe(300, 60);
  await touch('touchEnd');
  await expect(list).toBeHidden();

  await swipe(60, 300);
  await touch('touchEnd');
  await expect(list).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state?.depth ?? 0)).toBe(0);

  // To the left, the channel comes back, also from a list that was changed.
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'Direct messages' }).tap();
  await swipe(330, 130);
  expect(await at('.channel-page')).toBe(200);
  await touch('touchEnd');
  await expect(page.getByRole('heading', { name: 'general', exact: true })).toBeVisible();
  await expect(list).toBeHidden();
  await page.waitForTimeout(400);
  expect(await at('.channel-page')).toBe(0);
  await swipe(60, 300);
  await touch('touchEnd');
  await expect(page.getByRole('button', { name: 'Guild: Open Comms' })).toBeVisible();

  // The post of a forum lies on top of the posts, which stay where they were.
  const all = await (await context.request.get('/api/guilds')).json();
  const own = await context.request.post('/api/guilds', { data: { name: `Forum ${unique()}` } });
  const guild = await own.json();
  expect(all.length).toBeGreaterThan(0);
  const made = await context.request.post('/api/channels', { data: { guild_id: guild.id, name: 'ideas', kind: 'forum' } });
  const forum = await made.json();
  for (let i = 0; i < 15; i++) {
    const data = { title: `Idea ${i}.`, body: 'What about it?' };
    expect((await context.request.post(`/api/channels/${forum.id}/messages`, { data })).status()).toBe(201);
  }
  await page.getByRole('button', { name: guild.name, exact: true }).tap();
  await list.getByRole('button', { name: 'ideas', exact: true }).tap();
  await page.getByRole('button', { name: /Idea 2\./ }).scrollIntoViewIfNeeded();
  const scrolled = () => page.locator('.posts').evaluate((el) => el.scrollTop);
  const before = await scrolled();
  expect(before).toBeGreaterThan(0);
  await page.getByRole('button', { name: /Idea 2\./ }).tap();
  await expect(page.getByRole('heading', { name: 'Idea 2.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New post' })).toBeHidden();
  await page.waitForTimeout(400);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/post-phone.png` });
  await swipe(60, 300);
  await touch('touchEnd');
  await expect(page.locator('.post-page')).toHaveCount(0);
  expect(await scrolled()).toBe(before);
  await swipe(330, 100);
  await touch('touchEnd');
  await expect(page.getByRole('heading', { name: 'Idea 2.' })).toBeVisible();
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'All posts' }).tap();
  await expect(page.locator('.post-page')).toHaveCount(0);
  await page.getByRole('button', { name: /Idea 2\./ }).tap();
  await page.getByRole('button', { name: 'All posts' }).tap();
  await expect(page.locator('.post-page')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Idea 2\./ })).toBeVisible();
});

test('on a phone, menus and windows come from the bottom and go back there', async ({ browser }) => {
  const { page } = await newUserOnPhone(browser);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const id = unique();
  await page.getByRole('textbox', { name: /^Message #/ }).fill(`sheet ${id}`);
  await page.getByRole('button', { name: 'Send' }).tap();
  const own = message(page, `sheet ${id}`);
  const shot = async (name: string) => {
    if (!process.env.SHOTS) return;
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  };
  /** Where the upper end of a window is while something happens. */
  const heights = async (selector: string, action: () => Promise<void>) => {
    const found = page.evaluate(async (selector) => {
      const all: number[] = [];
      for (let i = 0; i < 45; i++) {
        await new Promise(requestAnimationFrame);
        const el = document.querySelector(selector);
        if (el) all.push(el.getBoundingClientRect().y);
      }
      return all;
    }, selector);
    await action();
    const ys = await found;
    return ys.filter((y, i) => y !== ys[i - 1]);
  };
  const menu = page.getByRole('dialog', { name: 'More', exact: true });

  const up = await heights('.menu-list[open]', () => own.getByRole('button', { name: 'More', exact: true }).tap());
  expect(up.length).toBeGreaterThan(3);
  expect(up).toEqual([...up].sort((a, b) => b - a));
  await expect(menu).toBeInViewport({ ratio: 1 });
  const box = (await menu.boundingBox())!;
  expect([box.x, box.width, Math.round(box.y + box.height)]).toEqual([0, 390, 844]);
  await shot('sheet-message');
  const down = await heights('.leaving', () => page.touchscreen.tap(195, 30));
  expect(down.length).toBeGreaterThan(3);
  expect(down).toEqual([...down].sort((a, b) => a - b));
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.leaving')).toHaveCount(0);

  // A finger pulls it down, or lets it go back up.
  const { touch } = await fingerOn(page);
  const pull = async (from: number, to: number) => {
    await touch('touchStart', { x: 195, y: from });
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', { x: 195, y: from + ((to - from) * i) / 10 });
      await page.waitForTimeout(16);
    }
  };
  await own.getByRole('button', { name: 'More', exact: true }).tap();
  await page.waitForTimeout(400);
  await pull(box.y + 10, box.y + 70);
  expect(Math.round((await menu.boundingBox())!.y - box.y)).toBe(60);
  await page.waitForTimeout(150); // So that it is not a throw.
  await touch('touchMove', { x: 195, y: box.y + 70 });
  await touch('touchEnd');
  await page.waitForTimeout(300);
  expect((await menu.boundingBox())!.y).toBe(box.y);
  await pull(box.y + 10, 800);
  await touch('touchEnd');
  await expect(menu).toHaveCount(0);

  // Reactions, and a question before deleting.
  await own.getByRole('button', { name: 'Add reaction' }).tap();
  const reactions = page.getByRole('dialog', { name: 'Add reaction' });
  await expect(reactions).toBeVisible();
  await shot('sheet-reactions');
  await reactions.getByRole('button', { name: '🎉' }).tap();
  await expect(reactions).toHaveCount(0);
  await expect(own.getByRole('button', { name: '🎉 1' })).toBeVisible();
  const remove = async () => {
    await own.getByRole('button', { name: 'More', exact: true }).tap();
    await menu.getByRole('button', { name: 'Delete' }).tap();
    await expect(menu).toHaveCount(0);
  };
  const question = page.getByRole('dialog', { name: 'Delete' });
  await remove();
  await shot('sheet-question');
  await page.touchscreen.tap(195, 30);
  await expect(question).toHaveCount(0);
  await expect(own).toBeVisible();
  await remove();
  await question.getByRole('button', { name: 'Delete' }).tap();
  await expect(own).toHaveCount(0);

  // What can be done with a channel has names, and is gone once a window opens.
  const more = page.getByRole('dialog', { name: 'More about this channel' });
  await page.getByRole('button', { name: 'More about this channel' }).tap();
  await shot('sheet-channel');
  await more.getByRole('button', { name: 'Notify me of' }).tap();
  const notify = page.getByRole('dialog', { name: 'Notify me of' });
  await expect(notify.getByRole('button', { name: 'Only mentions and replies to you' })).toBeInViewport({ ratio: 1 });
  await expect(more).toHaveCount(0);
  await shot('sheet-notify');
  await notify.getByRole('button', { name: 'Nothing' }).tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // A long window scrolls first, and only then moves.
  await page.setViewportSize({ width: 390, height: 300 });
  await page.getByRole('textbox', { name: /^Message #/ }).fill(`long ${id}`);
  await page.getByRole('button', { name: 'Send' }).tap();
  await message(page, `long ${id}`).getByRole('button', { name: 'More', exact: true }).tap();
  await page.waitForTimeout(400);
  await menu.evaluate((el) => (el.scrollTop = 150));
  await pull(120, 200);
  await touch('touchEnd');
  await page.waitForTimeout(500);
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => el.scrollTop)).toBeLessThan(150);
  await menu.evaluate((el) => (el.scrollTop = 0));
  await pull(70, 290);
  await touch('touchEnd');
  await expect(menu).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('on a phone, settings and search are pages that come from the right', async ({ browser }) => {
  const { page, context } = await newUserOnPhone(browser);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const id = unique();
  const shot = async (name: string) => {
    await page.waitForTimeout(350);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  };
  const list = page.getByRole('navigation', { name: 'Channels' });
  const dialog = (name: string) => page.getByRole('dialog', { name, exact: true });
  const back = (name: string) => dialog(name).getByRole('button', { name: 'Back', exact: true });
  await page.getByRole('textbox', { name: /^Message #/ }).fill(`needle ${id}`);
  await page.getByRole('button', { name: 'Send' }).tap();
  await expect(message(page, `needle ${id}`)).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();

  // One page deeper at a time, and back again.
  await page.getByRole('button', { name: /^Account/ }).tap();
  await shot('page-account');
  expect(await dialog('Account').boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await dialog('Account').evaluate((el) => (el.scrollTop = 400));
  await expect(back('Account')).toBeInViewport({ ratio: 1 });
  await dialog('Account').getByRole('button', { name: 'Theme' }).tap();
  await shot('page-theme');
  await expect(dialog('Theme').getByText('Like the system')).toBeVisible();
  await page.goBack();
  await expect(dialog('Theme')).toHaveCount(0);
  await expect(dialog('Account')).toBeVisible();
  expect(await dialog('Account').evaluate((el) => el.scrollTop)).toBeGreaterThan(300);
  await dialog('Account').getByRole('button', { name: 'Devices' }).tap();
  await expect(dialog('Devices').getByText('This device')).toBeVisible();
  await page.waitForTimeout(350);

  // With a finger, which can change its mind.
  const { touch, swipe } = await fingerOn(page);
  await swipe(60, 200);
  expect(Math.round((await dialog('Devices').boundingBox())!.x)).toBe(130);
  for (let x = 190; x >= 70; x -= 10) {
    await touch('touchMove', { x, y: 300 });
    await page.waitForTimeout(16);
  }
  await touch('touchEnd');
  await page.waitForTimeout(300);
  expect((await dialog('Devices').boundingBox())!.x).toBe(0);
  await swipe(60, 320);
  await touch('touchEnd');
  await expect(dialog('Devices')).toHaveCount(0);
  await expect(dialog('Account')).toBeVisible();
  await back('Account').tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.leaving')).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state?.depth ?? 0)).toBe(0);

  // What goes wrong is said on the page where it happens.
  await context.request.post('/api/guilds', { data: { name: `Deep ${id}` } });
  await page.getByRole('button', { name: `Deep ${id}`, exact: true }).tap();
  await page.getByRole('button', { name: `Guild: Deep ${id}` }).tap();
  await shot('page-guild');
  await dialog('Guild').getByRole('button', { name: 'Your nickname here' }).tap();
  await page.route('**/nickname', (route) => route.fulfill({ status: 400, json: { error: 'No such name' } }));
  await dialog('Your nickname here').getByRole('textbox').fill('Deep');
  await dialog('Your nickname here').getByRole('button', { name: 'Save nickname' }).tap();
  await expect(dialog('Your nickname here').getByRole('alert')).toBeVisible();
  await back('Your nickname here').tap();
  await expect(dialog('Your nickname here')).toHaveCount(0);
  await back('Guild').tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // What was found is below the search, which moves away.
  await page.getByRole('button', { name: 'Open Comms', exact: true }).tap();
  await list.getByRole('button', { name: 'Lounge', exact: true }).tap();
  await page.getByRole('button', { name: 'Search' }).tap();
  await dialog('Search').getByLabel('Search messages').fill(`needle ${id}`);
  await dialog('Search').getByText(`needle ${id}`).last().waitFor();
  await shot('page-search');
  await dialog('Search').locator('.found-message').first().tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(message(page, `needle ${id}`)).toBeInViewport();
  expect(errors).toEqual([]);
});

test('on a phone, whoever mutes can unmute again', async ({ browser }) => {
  const { page } = await newUserOnPhone(browser);
  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();
  await page.getByRole('button', { name: 'Lounge', exact: true }).tap();
  await page.getByRole('button', { name: 'Join voice' }).click(HELD);
  const call = page.getByRole('main');
  for (const [on, off] of [['Mute', 'Unmute'], ['Deafen', 'Undeafen']] as const) {
    await call.getByRole('button', { name: on, exact: true }).tap();
    await call.getByRole('button', { name: off, exact: true }).tap();
    await expect(call.getByRole('button', { name: on, exact: true })).toBeVisible();
  }
});

test('on a phone, the call stays at the bottom of every page, and opens from there', async ({ browser }) => {
  const [{ page }, bob] = await Promise.all([newUserOnPhone(browser), newUser(browser, 'bob')]);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const id = unique();
  const shot = async (name: string) => {
    await page.waitForTimeout(350);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  };
  const list = page.getByRole('navigation', { name: 'Channels' });
  const bar = page.getByRole('group', { name: 'Voice controls' });
  const call = page.getByRole('dialog', { name: 'Call', exact: true });
  await joinVoice(bob.page);
  await bob.page.getByRole('main').getByRole('button', { name: 'Turn camera on' }).click();
  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();
  await list.getByRole('button', { name: 'Lounge', exact: true }).tap();
  await page.getByRole('button', { name: 'Join voice' }).click(HELD);
  await expect(page.getByRole('main').getByRole('button', { name: 'Leave voice' })).toBeVisible();
  // The call itself is there, so it needs no bar.
  await expect(bar).toHaveCount(0);

  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();
  await expect(bar).toContainText('Connected');
  await expectPing(bar);
  await shot('call-list');
  const place = (await bar.boundingBox())!;
  expect(Math.round(place.y + place.height)).toBe(844);
  // Nothing is behind it.
  const account = (await page.getByRole('button', { name: 'Sign out' }).boundingBox())!;
  expect(account.y + account.height).toBeLessThanOrEqual(place.y);
  await list.getByRole('button', { name: 'general', exact: true }).tap();
  await page.getByRole('textbox', { name: /^Message #/ }).fill(`in the call ${id}`);
  await page.getByRole('button', { name: 'Send' }).tap();
  await shot('call-channel');
  await bar.getByRole('button', { name: 'Mute', exact: true }).tap();
  await expect(bar.getByRole('button', { name: 'Unmute' })).toBeVisible();
  await expect(bob.page.getByRole('main').locator('.flags svg, .flags .icon').first()).toBeVisible();

  // The whole call, which goes back into the bar with a finger, a button or the browser.
  const { touch } = await fingerOn(page);
  const open = async () => {
    await bar.getByRole('button', { name: /Connected/ }).tap();
    await page.waitForTimeout(350);
    await expect(call).toBeVisible();
  };
  await open();
  await expect(call.getByLabel(`${bob.name}'s camera`)).toBeVisible();
  await expect.poll(() => call.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  await shot('call-screen');
  expect(await call.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  const video = (await call.locator('video').boundingBox())!;
  const [x, y] = [video.x + video.width / 2, video.y + 20];
  await touch('touchStart', { x, y });
  for (let i = 1; i <= 10; i++) {
    await touch('touchMove', { x, y: y + i * 35 });
    await page.waitForTimeout(16);
  }
  expect((await call.boundingBox())!.y).toBeGreaterThan(250);
  await touch('touchEnd');
  // What moves away still shows the camera.
  expect(await page.locator('.leaving video').evaluate((v: HTMLVideoElement) => !!v.srcObject)).toBe(true);
  await expect(call).toHaveCount(0);
  await expect(page.locator('.leaving')).toHaveCount(0);
  await open();
  await call.getByRole('button', { name: 'Make the call small' }).tap();
  await expect(call).toHaveCount(0);
  await open();
  await page.goBack();
  await expect(call).toHaveCount(0);
  await expect(message(page, `in the call ${id}`)).toBeVisible();

  // The end of the call takes everything of it away.
  await open();
  await call.getByRole('button', { name: 'Leave voice' }).tap();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.leaving, .call-bar')).toHaveCount(0);
  const composer = (await page.locator('.composer').boundingBox())!;
  expect(composer.y + composer.height).toBeGreaterThan(780);

  // Someone who calls comes from the top, and goes back there.
  const { name } = await (await page.context().request.get('/api/me')).json();
  await openChat(bob.page, name);
  const found = page.evaluate(async () => {
    const all: number[] = [];
    while (all.length < 30) {
      await new Promise(requestAnimationFrame);
      const el = document.querySelector('.incoming');
      if (el) all.push(el.getBoundingClientRect().y);
    }
    return all;
  });
  await bob.page.getByRole('button', { name: 'Call', exact: true }).click();
  const coming = await found;
  expect(coming[0]!).toBeLessThan(0);
  expect(Math.round(coming.at(-1)!)).toBe(16);
  await shot('call-incoming');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Answer' }).tap();
  await expect(page.locator('.incoming')).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: 'Leave voice' })).toBeVisible();

  // From elsewhere, the call leads to its conversation.
  await page.getByRole('main').getByRole('button', { name: 'Channels' }).tap();
  await open();
  await call.getByRole('button', { name: 'Open the conversation' }).tap();
  await expect(call).toHaveCount(0);
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole('heading', { name: bob.name })).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Leave voice' }).tap();
  expect([...errors, ...bob.errors]).toEqual([]);
});

test('on a phone, pictures grow out of the small ones, and go back there', async ({ browser }) => {
  const { page } = await newUserOnPhone(browser);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const data = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1200, height: 800 });
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#c40';
    paint.fillRect(0, 0, 1200, 800);
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  const file = { name: `${unique()}.png`, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
  await page.locator('.composer input[type=file]').setInputFiles(file);
  await page.getByRole('button', { name: 'Send' }).tap();
  const small = page.getByRole('button', { name: `Open ${file.name}` });
  await expect(small).toBeVisible();
  await page.waitForTimeout(500);
  await small.scrollIntoViewIfNeeded();
  const from = (await small.locator('img').boundingBox())!;
  const viewer = page.getByRole('dialog', { name: file.name });

  /** Where the picture is in each frame while something happens. */
  const places = async (selector: string, action: () => Promise<void>) => {
    const found = page.evaluate(async (selector) => {
      const all: { x: number; y: number; width: number }[] = [];
      for (let i = 0; i < 60; i++) {
        await new Promise(requestAnimationFrame);
        const box = document.querySelector(selector)?.getBoundingClientRect();
        if (box?.width) all.push({ x: box.x, y: box.y, width: box.width });
      }
      return all;
    }, selector);
    await action();
    return found;
  };
  const near = (place: { x: number; y: number; width: number }) =>
    Math.abs(place.x - from.x) + Math.abs(place.y - from.y) + Math.abs(place.width - from.width);

  const growing = await places('.viewer[open] img', () => small.tap());
  expect(near(growing[0]!)).toBeLessThan(near(growing.at(-1)!));
  expect(growing[0]!.width).toBeLessThan(385);
  expect(Math.round(growing.at(-1)!.width)).toBe(390);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/picture.png` });
  const shrinking = await places('.leaving img', () => page.goBack().then(() => {}));
  expect(shrinking.length).toBeGreaterThan(3);
  expect(near(shrinking.at(-1)!)).toBeLessThan(6);
  await expect(page.locator('.leaving')).toHaveCount(0);

  // A finger takes it down.
  await small.tap();
  await page.waitForTimeout(350);
  const { touch } = await fingerOn(page);
  await touch('touchStart', { x: 200, y: 400 });
  for (let i = 1; i <= 10; i++) {
    await touch('touchMove', { x: 200, y: 400 + i * 40 });
    await page.waitForTimeout(16);
  }
  const back = await places('.leaving img', () => touch('touchEnd').then(() => {}));
  expect(near(back.at(-1)!)).toBeLessThan(6);
  await expect(viewer).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('windows open on a phone while the list of channels is hidden', async ({ browser }) => {
  const { page } = await newUserOnPhone(browser);
  const id = unique();
  await page.getByRole('textbox', { name: /^Message #/ }).fill(`later ${id}`);
  await page.getByRole('button', { name: 'Send' }).tap();
  await message(page, `later ${id}`).getByRole('button', { name: 'More', exact: true }).tap();
  await page.locator('.menu-list').getByRole('button', { name: 'Remind me' }).tap();
  await page.getByRole('dialog', { name: 'Remind me' }).getByRole('button', { name: 'In 1 hour' }).tap();
  await expect(page.getByRole('alert')).toContainText('You will be reminded');
  await page.getByRole('button', { name: 'Channels' }).tap();
  await page.getByRole('button', { name: 'Inbox', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Guild: Open Comms' })).not.toBeInViewport();
});

test('windows fit on a narrow phone', async ({ browser }) => {
  const { page, context } = await newUserOnPhone(browser, { width: 360, height: 640 });
  // Long names must not make them wider.
  const post = async (url: string, data: object) => (await context.request.post(url, { data })).json();
  const { id: guild_id } = await post('/api/guilds', { name: 'Narrow' });
  for (const kind of ['text', 'voice']) {
    await post('/api/channels', { guild_id, name: `a-${kind}-channel-with-a-very-long-name`, kind });
  }
  await post(`/api/guilds/${guild_id}/groups`, { name: 'Those who look after everything in here' });
  await page.getByRole('button', { name: 'Channels' }).tap();
  await page.getByRole('button', { name: 'Narrow', exact: true }).tap();
  await page.getByRole('button', { name: /a-text-channel/ }).tap();
  const fits = async (name: string) => {
    const dialog = page.getByRole('dialog', { name, exact: true });
    await expect(dialog).toBeVisible();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/narrow-${name}.png` });
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth), name).toBe(0);
    return dialog;
  };
  await page.getByRole('button', { name: 'Search' }).tap();
  const search = await fits('Search');
  await expect(search.getByLabel('Where')).toBeInViewport({ ratio: 1 });
  await search.getByRole('button', { name: 'Filters' }).tap();
  await expect(search.getByLabel('First day')).toBeVisible();
  await fits('Search');
  await search.getByRole('button', { name: 'Back' }).tap();

  await page.getByRole('button', { name: 'Channels' }).tap();
  await page.getByRole('button', { name: /^Events/ }).tap();
  const events = page.getByRole('dialog', { name: 'Events' });
  await events.getByRole('button', { name: 'New event' }).tap();
  await expect(events.getByLabel('Start')).toBeVisible();
  const planning = await fits('New event');
  await planning.getByRole('button', { name: 'Back' }).tap();
  await expect(planning).toHaveCount(0);
  await events.getByRole('button', { name: 'Back' }).tap();

  await page.getByRole('button', { name: 'Guild: Narrow' }).tap();
  await expect(page.getByLabel('File for a new sound')).toBeVisible();
  const settings = await fits('Guild');
  await settings.getByRole('button', { name: 'Back' }).tap();
});

async function newUserOnPhone(browser: Browser, viewport = { width: 390, height: 844 }) {
  const context = await browser.newContext({
    viewport,
    hasTouch: true,
    isMobile: true,
  });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/#invite=${await newInvite(browser)}`);
  await page.getByLabel('Name').fill(`phone-${unique()}`);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).tap();
  await expect(page.getByRole('main').getByRole('button', { name: 'Channels' })).toBeVisible();
  return { page, context };
}
