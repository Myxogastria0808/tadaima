---
title: Security
description: How @myxogastria0808/tadaima handles passwords and what it relies on
---

## Who does what

The greeter runs as the unprivileged `greeter` user. It cannot log anyone in by itself: greetd runs as root, authenticates users through PAM, and refuses to start a session that has not been authenticated.

The greeter does see every password that is typed into it. Review your greeter and its dependencies with that in mind.

## Passwords

- The password is sent to greetd over the Unix socket in `GREETD_SOCK`, once per login attempt, and only in response to a prompt that asks for it (`Password:`).
- Any other question from PAM, e.g. for a one-time code or the PIN of a security key, goes to the user. The password is never used as the answer, wherever the question comes in the PAM configuration.
- Passwords and other answers are never written to disk, logged, or included in error messages.
- JavaScript cannot erase strings from memory, so they stay in the greeter process until it exits. Call `app.quit()` in `onSuccess`, as the examples and templates do.

## Error messages

A rejected login is always reported as `Authentication failed`. greetd's own description can differ between a wrong password and an unknown user, depending on the PAM configuration, and would allow anyone at the login screen to find out which users exist.

Messages that PAM modules address to the user are shown as well. Some of them, such as the one from `pam_faillock` about a locked account, only appear for existing users. Use the `silent` option of `pam_faillock` if that matters to you.

## Files

- **`state.json`** contains the last username and session name, and no secrets. It is readable by all local users.
- **The cache directory** must only be writable by `greeter` and root.
- **The greeter binary** must only be writable by root. Anyone who can replace it can read passwords.
- **The unpacked bundle**: a binary built with `ags bundle` writes its JavaScript to `$XDG_RUNTIME_DIR` and runs it from there. If that variable is not set it uses `/tmp`, where other local users could interfere. This cannot happen with the launch command used in this wiki, because cage refuses to start without `XDG_RUNTIME_DIR`. Make sure it is set if you use a different command.

## Limitations

- An expired password cannot be changed on the login screen, because greetd does not support it. The login fails with the message from PAM. Use a text console to change the password.
- Limiting the number of login attempts is up to PAM, for example with `pam_faillock`.
- `cage -s` allows switching to other virtual terminals from the login screen. This is intended as a fallback when the greeter does not work. Text consoles have their own PAM configuration (`login`), so a second factor that is only set up for greetd is not needed there. Remove `-s` to turn switching off.

## Reporting a vulnerability

Please [report it privately on GitHub](https://github.com/Myxogastria0808/tadaima/security/advisories/new) instead of opening a public issue.
