// Notices the key for push to talk on Linux desktops of the newer kind, those with Wayland.
//
// Programs cannot read keys there. Instead, the desktop asks people which key they want to use, and
// then tells us when it is pressed. Other programs do not get this key while we want it. See
// https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.GlobalShortcuts.html

import dbus, { type MessageBus, type Variant as AnyVariant } from '@particle/dbus-next';
import { ID } from './system.js';

const { Message, MessageType, Variant } = dbus;

const PORTAL = 'org.freedesktop.portal.Desktop';
const DESKTOP = '/org/freedesktop/portal/desktop';
const SHORTCUTS = 'org.freedesktop.portal.GlobalShortcuts';

/** What the desktop calls the keys that have another name in `KeyboardEvent.code`. */
const NAMES: Record<string, string> = {
  Backquote: 'grave', Minus: 'minus', Equal: 'equal', BracketLeft: 'bracketleft', BracketRight: 'bracketright',
  Backslash: 'backslash', Semicolon: 'semicolon', Quote: 'apostrophe', Comma: 'comma', Period: 'period',
  Slash: 'slash', IntlBackslash: 'less', Space: 'space', Enter: 'Return', Backspace: 'BackSpace', Tab: 'Tab',
  Escape: 'Escape', CapsLock: 'Caps_Lock', ScrollLock: 'Scroll_Lock', NumLock: 'Num_Lock', Pause: 'Pause',
  PrintScreen: 'Print', ContextMenu: 'Menu', Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End',
  PageUp: 'Page_Up', PageDown: 'Page_Down', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up',
  ArrowDown: 'Down', NumpadAdd: 'KP_Add', NumpadSubtract: 'KP_Subtract', NumpadMultiply: 'KP_Multiply',
  NumpadDivide: 'KP_Divide', NumpadDecimal: 'KP_Decimal', NumpadEnter: 'KP_Enter',
};

/** Undefined for keys that the desktop does not take on their own, such as Ctrl. People then choose another. */
function nameOf(code: string): string | undefined {
  const [, letter] = /^(?:Key|Digit)(.)$/.exec(code) ?? [];
  if (letter) return letter.toLowerCase();
  if (/^F\d+$/.test(code)) return code;
  if (/^Numpad\d$/.test(code)) return code.replace('Numpad', 'KP_');
  return NAMES[code];
}

/** Does the same as `KeyWatcher` in keys.ts. */
export class KeyPortal {
  private bus: Promise<MessageBus> | undefined;
  private code: string | null = null;
  private session: string | undefined;
  private down = false;
  private requests = 0;
  private answers = new Map<string, (results: Record<string, AnyVariant> | undefined) => void>();

  constructor(private readonly tell: (down: boolean) => void) {}

  /** `code` is as in `KeyboardEvent.code`. */
  watch(code: string | null) {
    if (code === this.code) return;
    this.code = code;
    this.set(false);
    void this.close();
    if (code) this.open(code).catch((e) => console.warn('The desktop does not tell us about keys:', e));
  }

  /** The desktop goes on telling us. */
  leftWindow() {}

  private set(down: boolean) {
    if (down === this.down) return;
    this.down = down;
    this.tell(down);
  }

  private async open(code: string) {
    const token = `open_comms_${++this.requests}`;
    const created = await this.request('CreateSession', 'a{sv}', [], {
      session_handle_token: new Variant('s', token),
    });
    const session = created?.session_handle?.value as string | undefined;
    if (!session) return;
    // Something else was chosen in the meantime, or the call has ended.
    if (this.code !== code) return this.call('org.freedesktop.portal.Session', 'Close', '', [], session);
    this.session = session;
    const trigger = nameOf(code);
    const shortcut = {
      description: new Variant('s', 'Push to talk'),
      ...(trigger && { preferred_trigger: new Variant('s', trigger) }),
    };
    // Named after the key, because the desktop remembers what was chosen for each name.
    await this.request('BindShortcuts', 'oa(sa{sv})sa{sv}', [session, [[`talk-${code}`, shortcut]], ''], {});
  }

  private async close() {
    const { session } = this;
    this.session = undefined;
    if (session) await this.call('org.freedesktop.portal.Session', 'Close', '', [], session).catch(() => {});
  }

  private connect(): Promise<MessageBus> {
    this.bus ??= this.start().catch((e) => {
      this.bus = undefined;
      throw e;
    });
    return this.bus;
  }

  private async start(): Promise<MessageBus> {
    const bus = dbus.sessionBus();
    // Without a listener, a lost connection would end the app.
    bus.on('error', (e) => {
      console.warn('Lost the connection to the desktop:', e);
      this.bus = this.session = undefined;
      this.set(false);
    });
    bus.on('message', (message) => {
      if (message.type !== MessageType.SIGNAL) return;
      if (message.member === 'Response') {
        const [failed, results] = message.body;
        this.answers.get(message.path)?.(failed ? undefined : results);
      } else if (message.interface === SHORTCUTS && message.body[0] === this.session) {
        if (message.member === 'Activated') this.set(true);
        if (message.member === 'Deactivated') this.set(false);
      }
    });
    const send = (destination: string, path: string, iface: string, member: string, signature: string, body: unknown[]) =>
      bus.call(new Message({ destination, path, interface: iface, member, signature, body }));
    const rule = `type='signal',sender='${PORTAL}'`;
    await send('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'AddMatch', 's', [rule]);
    // So that the desktop knows whom it asks for. Older ones find out by themselves.
    await send(PORTAL, DESKTOP, 'org.freedesktop.host.portal.Registry', 'Register', 'sa{sv}', [ID, {}]).catch(() => {});
    return bus;
  }

  private async call(iface: string, member: string, signature: string, body: unknown[], path = DESKTOP) {
    const bus = await this.connect();
    await bus.call(new Message({ destination: PORTAL, path, interface: iface, member, signature, body }));
  }

  /** The answer comes later, as a signal, because the desktop may have to ask. Undefined when people say no. */
  private async request(member: string, signature: string, body: unknown[], options: Record<string, AnyVariant>) {
    const bus = await this.connect();
    const token = `open_comms_${++this.requests}`;
    const sender = (bus as unknown as { name: string }).name.slice(1).replaceAll('.', '_');
    const path = `${DESKTOP}/request/${sender}/${token}`;
    const answer = new Promise<Record<string, AnyVariant> | undefined>((resolve) => this.answers.set(path, resolve));
    try {
      await this.call(SHORTCUTS, member, signature, [...body, { ...options, handle_token: new Variant('s', token) }]);
      return await answer;
    } finally {
      this.answers.delete(path);
    }
  }
}
