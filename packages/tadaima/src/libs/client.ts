// greetd authentication client.
//
// Communicates with greetd directly via Unix socket using the greetd-ipc(7)
// protocol. No external dependencies (Astal Greet is NOT used).
//
// greetd expects greeters to handle auth retries internally — the greeter
// must not exit on failure. This client returns a result object instead of
// throwing, so the UI can display errors and let the user retry.
//
// References:
// - greetd IPC protocol: https://man.archlinux.org/man/greetd-ipc.7.en
// - greetd retry design: https://github.com/apognu/tuigreet/issues/24

import GLib from 'gi://GLib';
import { greetd } from './greetd';
import { CacheManager } from './cache';
import { SessionManager } from './sessions';
import type { Session } from './sessions';

/**
 * Result of a login attempt, matching greetd-ipc response schema.
 */
export type LoginResult = { type: 'success' } | { type: 'error'; description: string };

/**
 * Configuration for {@link createGreeter}.
 */
export type GreeterConfig = {
  /** Directories to search for `.desktop` session files. */
  sessionDirs: string[];
  /** Path to the JSON state cache file. */
  cachePath: string;
};

/**
 * A question from PAM that the password does not answer, e.g. for a one-time code.
 */
export type AuthPrompt = {
  /** The question, e.g. `"Verification code: "`, after any messages that came before it. */
  message: string;
  /** Whether to hide the answer while it is typed. */
  secret: boolean;
};

/**
 * Callbacks for {@link createGreeter}'s `createLoginHandler`.
 *
 * Value callbacks (`username`, `password`, `selectedSession`) are called
 * at login time to read the current widget values. They are functions
 * (not static values) because GTK widget refs are assigned after JSX
 * evaluation via the `$` prop.
 */
export type LoginHandlerCallbacks = {
  /** Returns the current username input value. */
  username: () => string;
  /** Returns the current password input value or, after `onPrompt`, the answer. */
  password: () => string;
  /** Returns the currently selected session, or undefined if none. */
  selectedSession: () => Session | undefined;
  /** Called when login starts or an answer is sent. Use to disable UI, show spinner, etc. */
  onLoggingIn?: () => void;
  /**
   * Called when PAM asks for something other than the password. Show the question,
   * clear the password input (otherwise the password is sent as the answer), and
   * let the user type. Call the login handler again to send the answer.
   *
   * Without this callback, logins that need a second factor fail.
   */
  onPrompt?: (prompt: AuthPrompt) => void;
  /** Called with messages from PAM during the login, e.g. to touch a security key. */
  onMessage?: (message: string) => void;
  /**
   * Called on successful login. State is already saved at this point.
   *
   * Exit the greeter here (`app.quit()`): greetd starts the session once the
   * greeter is gone, and only kills it after a 5 second timeout.
   */
  onSuccess?: () => void;
  /** Called on failure with the error description. */
  onError: (message: string) => void;
};

/**
 * The function returned by {@link createGreeter}'s `createLoginHandler`. Call it
 * on login button click or Enter key, both to log in and to answer a prompt.
 * Calls are ignored while greetd is busy.
 */
export type LoginHandler = {
  (): Promise<void>;
  /** Gives up on a login that waits for an answer. `onError` is called as usual. */
  cancel: () => void;
};

/**
 * Whether a prompt asks for the account's password and nothing else.
 *
 * PAM only tells the text of a question. Second factors can come first and also
 * mention a password (`One-time password (OATH) for ...`), so this is strict:
 * anything it does not recognize is left to the user. greetd does not translate
 * the text.
 */
const asksForPassword = (message: string) => /^password( for .+)?: *$/i.test(message);

/**
 * Turns a `.desktop` `Exec` line into the `cmd` array for `start_session`.
 *
 * greetd joins `cmd` with spaces and runs it through `/bin/sh -c`, so arguments
 * containing special characters are quoted again to reach the session unchanged.
 */
const parseCommand = (exec: string): string[] => {
  const [, argv] = GLib.shell_parse_argv(exec);
  if (!argv) throw new Error('Failed to parse session command');
  return argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : GLib.shell_quote(arg)));
};

/**
 * Creates a greeter instance with session discovery, caching, and login handling.
 *
 * @param config - Greeter configuration (session directories and cache path).
 * @returns An object with sessions, cache state, and a login handler factory.
 *
 * @example
 * ```typescript
 * const { sessions, sessionNames, cache, createLoginHandler } = createGreeter({
 *   sessionDirs: ["/usr/share/wayland-sessions"],
 *   cachePath: "/var/cache/tadaima/state.json",
 * });
 * ```
 */
export const createGreeter = (config: GreeterConfig) => {
  const cache = new CacheManager(config.cachePath);
  const sessionManager = new SessionManager(config.sessionDirs);

  const login = async (
    username: string,
    password: string,
    exec: string,
    ask: (prompt: AuthPrompt) => Promise<string>,
    onMessage: (message: string) => void
  ): Promise<LoginResult> => {
    try {
      // Step 1: Parse the session command before authenticating, so that a
      // broken entry cannot leave an authenticated session behind.
      const cmd = parseCommand(exec);

      // Step 2: Create a session and answer greetd's messages. PAM decides how
      // many there are, and only `success` means the user is authenticated.
      const notices: string[] = [];
      let passwordSent = false;
      let res = await greetd.createSession(username);
      while (res.type === 'auth_message') {
        const { auth_message_type: type, auth_message: message } = res;
        if (type === 'info' || type === 'error') {
          notices.push(message);
          onMessage(message);
          res = await greetd.postAuthResponse();
        } else if (type === 'secret' && !passwordSent && asksForPassword(message)) {
          passwordSent = true;
          res = await greetd.postAuthResponse(password);
        } else {
          // The UI replaces the messages with the question, so repeat them.
          const question = [...notices.splice(0), message].join('\n');
          res = await greetd.postAuthResponse(await ask({ message: question, secret: type === 'secret' }));
        }
      }
      if (res.type === 'error') {
        // The description of an auth_error can reveal whether the user exists.
        const reason = res.error_type === 'auth_error' ? 'Authentication failed' : res.description;
        throw new Error([reason, ...notices].join('\n'));
      }

      // Step 3: Start the session
      const startRes = await greetd.startSession(cmd);
      if (startRes.type === 'error') throw new Error(startRes.description);

      return { type: 'success' as const };
    } catch (e) {
      // greetd keeps a failed session around and rejects every new login until
      // it is cancelled. If greetd is unreachable there is nothing to cancel.
      await greetd.cancelSession().catch(() => {});
      return {
        type: 'error' as const,
        description: e instanceof Error ? e.message : String(e),
      };
    }
  };

  /**
   * Creates a login handler function with concurrency guard, session
   * validation, state persistence, support for further prompts (e.g. for a
   * one-time code), and UI callbacks.
   *
   * @param callbacks - Value getters and event callbacks.
   * @returns An async function to call on login button click or Enter key.
   *
   * @example
   * ```typescript
   * const handleLogin = createLoginHandler({
   *   username: () => usernameEntry.text,
   *   password: () => passwordEntry.text,
   *   selectedSession: () => sessions[dropdown.selected],
   *   onLoggingIn: () => { button.sensitive = false; },
   *   onSuccess: () => app.quit(),
   *   onError: (msg) => { errorLabel.label = msg; },
   * });
   * ```
   */
  const createLoginHandler = (callbacks: LoginHandlerCallbacks): LoginHandler => {
    let loggingIn = false;
    // Set while a login waits for the user to answer a prompt.
    let pending: { answer: (text: string) => void; abort: (reason: Error) => void } | null = null;

    const ask = (prompt: AuthPrompt) =>
      new Promise<string>((answer, abort) => {
        if (!callbacks.onPrompt) throw new Error(`Unsupported authentication prompt: ${prompt.message}`);
        pending = { answer, abort };
        callbacks.onPrompt(prompt);
      });

    const cancel = () => {
      pending?.abort(new Error('Login cancelled'));
      pending = null;
    };

    const handleLogin = async () => {
      if (pending) {
        const { answer } = pending;
        const text = callbacks.password();
        callbacks.onLoggingIn?.();
        pending = null;
        answer(text);
        return;
      }
      if (loggingIn) return;

      const session = callbacks.selectedSession();
      if (!session) {
        callbacks.onError('No session selected');
        return;
      }

      loggingIn = true;
      callbacks.onLoggingIn?.();

      try {
        const username = callbacks.username();
        const result = await login(username, callbacks.password(), session.exec, ask, (message) =>
          callbacks.onMessage?.(message)
        );

        if (result.type === 'success') {
          try {
            cache.save(username, session.name);
          } catch (e) {
            // Already logged in: an unwritable cache must not turn that into a failure.
            console.warn(`tadaima: failed to save login state: ${e}`);
          }
          callbacks.onSuccess?.();
        } else {
          callbacks.onError(result.description);
        }
      } finally {
        loggingIn = false;
        pending = null;
      }
    };

    return Object.assign(handleLogin, { cancel });
  };

  const sessions = sessionManager.getSessions();
  const cached = cache.load();

  return {
    /** Available desktop sessions discovered from `.desktop` files. */
    sessions,
    /** Session display names, convenience for `Gtk.DropDown.new_from_strings`. */
    sessionNames: sessions.map((s) => s.name),
    /** Cached state from the last successful login. */
    cache: {
      /** Last authenticated username, or `""` if no cache. */
      username: cached?.user ?? '',
      /**
       * Index of last session in `sessions`, or `0` if there is no cache or the
       * session is gone. Never negative: GTK throws on a negative `selected`.
       */
      sessionIndex: Math.max(
        0,
        sessions.findIndex((s) => s.name === cached?.session)
      ),
    },
    createLoginHandler,
  };
};
