// Stands in for the parts of a Linux desktop that apps talk to: the one that shows notifications,
// and the one that notices keys for them, which only exists with Wayland. It needs a session bus of
// its own, such as from `dbus-run-session`.

import { createRequire } from 'node:module';
import { join } from 'node:path';

const load = createRequire(join(import.meta.dirname, '../../apps/desktop/package.json'));
const { interface: service, Message, sessionBus, Variant } = load('@particle/dbus-next');
const { Interface } = service;

class Notifications extends Interface {
  shown = [];

  GetCapabilities() {
    return ['actions', 'body'];
  }

  GetServerInformation() {
    return ['test', 'test', '1', '1.2'];
  }

  Notify(program, replaces, icon, title, body, actions) {
    const id = replaces || this.shown.length + 1;
    this.shown.push({ id, title, body, actions, open: true });
    return id;
  }

  CloseNotification(id) {
    for (const n of this.shown) if (n.id === id) n.open = false;
    this.NotificationClosed(id, 3);
  }

  NotificationClosed(id, reason) {
    return [id, reason];
  }

  ActionInvoked(id, key) {
    return [id, key];
  }
}
Notifications.configureMembers({
  methods: {
    GetCapabilities: { outSignature: 'as' },
    GetServerInformation: { outSignature: 'ssss' },
    Notify: { inSignature: 'susssasa{sv}i', outSignature: 'u' },
    CloseNotification: { inSignature: 'u' },
  },
  signals: { NotificationClosed: { signature: 'uu' }, ActionInvoked: { signature: 'us' } },
});

const PORTAL = 'org.freedesktop.portal.Desktop';
const DESKTOP = '/org/freedesktop/portal/desktop';
const SHORTCUTS = 'org.freedesktop.portal.GlobalShortcuts';

/** Always says yes. */
function answerShortcuts(bus, shortcuts) {
  bus.addMethodHandler((message) => {
    if (message.path === shortcuts.session?.path && message.member === 'Close') {
      shortcuts.session = undefined;
      bus.send(Message.newMethodReturn(message));
      return true;
    }
    if (message.interface !== SHORTCUTS) return false;
    const { sender, body } = message;
    const options = body.at(-1);
    const name = sender.slice(1).replaceAll('.', '_');
    const request = `${DESKTOP}/request/${name}/${options.handle_token.value}`;
    const results = {};
    if (message.member === 'CreateSession') {
      const path = `${DESKTOP}/session/${name}/${options.session_handle_token.value}`;
      shortcuts.session = { path, sender };
      results.session_handle = new Variant('s', path);
    } else if (message.member === 'BindShortcuts') {
      const [[id, { preferred_trigger }]] = body[1];
      Object.assign(shortcuts.session, { id, key: preferred_trigger?.value });
    }
    bus.send(Message.newMethodReturn(message, 'o', [request]));
    const answer = Message.newSignal(request, 'org.freedesktop.portal.Request', 'Response', 'ua{sv}', [0, results]);
    answer.destination = sender;
    bus.send(answer);
    return true;
  });
}

export async function startDesktop() {
  const bus = sessionBus();
  const notifications = new Notifications('org.freedesktop.Notifications');
  bus.export('/org/freedesktop/Notifications', notifications);
  await bus.requestName('org.freedesktop.Notifications');
  const shortcuts = {};
  answerShortcuts(bus, shortcuts);
  await bus.requestName(PORTAL);
  return {
    /** What is on screen. */
    notifications: () => notifications.shown.filter((n) => n.open),
    /** Clicks the newest notification, or its button with this text. */
    click(button) {
      const { id, actions } = notifications.shown.findLast((n) => n.open);
      const at = button ? actions.indexOf(button) - 1 : actions.indexOf('default');
      if (at < 0) throw new Error(`It only has ${actions}`);
      notifications.ActionInvoked(id, actions[at]);
    },
    close: () => bus.disconnect(),
    /** The key that the app asked for, as it is called there. */
    key: () => shortcuts.session?.key,
    press(down) {
      const { path, sender, id } = shortcuts.session;
      const member = down ? 'Activated' : 'Deactivated';
      const signal = Message.newSignal(DESKTOP, SHORTCUTS, member, 'osta{sv}', [path, id, 0n, {}]);
      signal.destination = sender;
      bus.send(signal);
    },
  };
}
