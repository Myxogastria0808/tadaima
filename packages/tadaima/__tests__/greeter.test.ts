// Tests for the public API against a fake greetd. Runs on GJS: `pnpm run test`.
//
// The fake follows greetd's own state machine (greetd/src/context.rs, 0.10.3).
// In particular, a session that failed to authenticate stays "under
// configuration" and blocks new ones until it is cancelled.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import { createGreeter } from '../src/index';

type Message = { auth_message_type: 'visible' | 'secret' | 'info' | 'error'; auth_message: string };
/** A PAM stack: yields messages, receives the responses, returns whether the user may log in. */
type Pam = (username: string) => Generator<Message, boolean, string | undefined>;

const ask = (auth_message_type: Message['auth_message_type'], auth_message: string): Message => ({
  auth_message_type,
  auth_message,
});

const passwordOnly: Pam = function* () {
  return (yield ask('secret', 'Password: ')) === 'right';
};

const tmp = GLib.Dir.make_tmp('tadaima-test-XXXXXX');
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fakeGreetd = (() => {
  let pam: Pam = passwordOnly;
  let configuring: { conversation: ReturnType<Pam>; ready: boolean } | null = null;
  let requests: any[] = [];

  const success = { type: 'success' };
  const error = (description: string, error_type = 'error') => ({ type: 'error', error_type, description });

  const advance = (response?: string) => {
    if (!configuring) return error('no session under configuration');
    if (configuring.ready) return error('session has no pending questions');
    const next = configuring.conversation.next(response);
    if (!next.done) return { type: 'auth_message', ...next.value };
    if (!next.value) return error('pam_authenticate: USER_UNKNOWN', 'auth_error');
    configuring.ready = true;
    return success;
  };

  const handle = (request: any) => {
    requests.push(request);
    switch (request.type) {
      case 'create_session':
        if (configuring) return error('a session is already being configured');
        configuring = { conversation: pam(request.username), ready: false };
        return advance();
      case 'post_auth_message_response':
        return advance(request.response);
      case 'start_session': {
        const session = configuring;
        configuring = null;
        if (!session) return error('no session active');
        return session.ready ? success : error('session is not ready');
      }
      case 'cancel_session':
        configuring = null;
        return success;
    }
  };

  const path = `${tmp}/greetd.sock`;
  const service = new Gio.SocketService();
  service.add_address(
    Gio.UnixSocketAddress.new(path),
    Gio.SocketType.STREAM,
    Gio.SocketProtocol.DEFAULT,
    null as unknown as InstanceType<typeof Gio.UnixSocketAddress>
  );
  service.connect('incoming', (_, connection) => {
    const input = Gio.DataInputStream.new(connection.get_input_stream());
    input.set_byte_order(Gio.DataStreamByteOrder.HOST_ENDIAN);
    const length = input.read_int32(null);
    const request = JSON.parse(decoder.decode(input.read_bytes(length, null).toArray()));
    const response = encoder.encode(JSON.stringify(handle(request)));
    const output = Gio.DataOutputStream.new(connection.get_output_stream());
    output.set_byte_order(Gio.DataStreamByteOrder.HOST_ENDIAN);
    output.put_int32(response.length, null);
    output.write_bytes(GLib.Bytes.new(response), null);
    output.flush(null);
    return true;
  });
  service.start();
  GLib.setenv('GREETD_SOCK', path, true);

  return {
    reset(stack: Pam) {
      pam = stack;
      configuring = null;
      requests = [];
    },
    requests: (type: string) => requests.filter((r) => r.type === type),
    hasPendingSession: () => configuring !== null,
  };
})();

const login = (username: string, password: string, options: { exec?: string; cachePath?: string } = {}) =>
  new Promise<string>((resolve, reject) => {
    const { createLoginHandler } = createGreeter({
      sessionDirs: [],
      cachePath: options.cachePath ?? `${tmp}/state.json`,
    });
    createLoginHandler({
      username: () => username,
      password: () => password,
      selectedSession: () => ({ name: 'Test', exec: options.exec ?? '/bin/session' }),
      onSuccess: () => resolve('success'),
      onError: resolve,
    })().catch(reject);
  });

const equal = (actual: unknown, expected: unknown) => {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
};

const tests: Record<string, () => Promise<void> | void> = {
  async 'a wrong password can be retried'() {
    equal(await login('alice', 'wrong'), 'Authentication failed');
    equal(await login('alice', 'right'), 'success');
  },

  async 'a user rejected before any prompt does not block the next login'() {
    fakeGreetd.reset(function* (username) {
      return username.startsWith('-') ? false : yield* passwordOnly(username);
    });
    equal(await login('-x', 'right'), 'Authentication failed');
    equal(await login('alice', 'right'), 'success');
  },

  async 'an account without a password is not sent one'() {
    fakeGreetd.reset(function* (username) {
      return username === 'guest' || (yield* passwordOnly(username));
    });
    equal(await login('guest', 'typed anyway'), 'success');
    equal(fakeGreetd.requests('post_auth_message_response'), []);
  },

  async 'informational messages are acknowledged, not answered'() {
    fakeGreetd.reset(function* (username) {
      if ((yield ask('info', 'Touch the sensor')) !== undefined) return false;
      return yield* passwordOnly(username);
    });
    equal(await login('alice', 'right'), 'success');
    equal(await login('alice', 'wrong'), 'Authentication failed\nTouch the sensor');
  },

  async 'the password is only sent to the first secret prompt'() {
    for (const type of ['visible', 'secret'] as const) {
      fakeGreetd.reset(function* (username) {
        yield* passwordOnly(username);
        return (yield ask(type, 'Code: ')) === '123456';
      });
      equal(await login('alice', 'right'), 'Unsupported authentication prompt: Code: ');
      equal(fakeGreetd.requests('post_auth_message_response').length, 1);
      equal(fakeGreetd.requests('start_session'), []);
      equal(fakeGreetd.hasPendingSession(), false);
    }
  },

  async 'a malformed Exec line fails before anyone is authenticated'() {
    const message = await login('alice', 'right', { exec: 'session "unterminated' });
    equal(message.includes('quote'), true);
    equal(fakeGreetd.requests('create_session'), []);
    equal(fakeGreetd.hasPendingSession(), false);
  },

  async 'Exec arguments survive the shell greetd runs them through'() {
    equal(await login('alice', 'right', { exec: `sh -c "a; b 'c d'" --flag=x` }), 'success');
    const [, out] = GLib.shell_parse_argv(fakeGreetd.requests('start_session')[0].cmd.join(' '));
    equal(out, ['sh', '-c', "a; b 'c d'", '--flag=x']);
  },

  async 'an unwritable cache does not fail the login'() {
    equal(await login('alice', 'right', { cachePath: '/proc/tadaima/state.json' }), 'success');
  },

  'the cache is restored, and never yields values GTK rejects'() {
    GLib.mkdir_with_parents(`${tmp}/sessions`, 0o755);
    for (const name of ['A', 'B']) {
      GLib.file_set_contents(`${tmp}/sessions/${name}.desktop`, `[Desktop Entry]\nName=${name}\nExec=/bin/${name}\n`);
    }
    const restore = (contents: string) => {
      const cachePath = `${tmp}/restore.json`;
      GLib.file_set_contents(cachePath, contents);
      const { cache, sessionNames } = createGreeter({ sessionDirs: [`${tmp}/sessions`, '/missing'], cachePath });
      return [cache.username, sessionNames[cache.sessionIndex]];
    };
    equal(restore('{"user":"alice","session":"A"}'), ['alice', 'A']);
    equal(restore('{"user":"alice","session":"B"}'), ['alice', 'B']);

    const { cache, sessionNames } = createGreeter({ sessionDirs: [`${tmp}/sessions`], cachePath: '/missing' });
    equal(cache, { username: '', sessionIndex: 0 });
    equal(restore('{"user":"alice","session":"Removed"}'), ['alice', sessionNames[0]]);
    for (const invalid of ['', '{', 'null', '[]', '{"user":1,"session":"A"}', '{"user":"alice"}']) {
      equal(restore(invalid), ['', sessionNames[0]]);
    }
  },
};

const loop = new GLib.MainLoop(null, false);
let failed = 0;

const main = async () => {
  for (const [name, run] of Object.entries(tests)) {
    fakeGreetd.reset(passwordOnly);
    try {
      await run();
      print(`ok      ${name}`);
    } catch (e) {
      failed++;
      print(`FAILED  ${name}\n        ${e instanceof Error ? e.message : e}`);
    }
  }
};

main().finally(() => {
  GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(tmp)}`);
  loop.quit();
});
loop.run();

print(failed ? `${failed} test(s) failed` : 'All tests passed');
System.exit(failed ? 1 : 0);
