---
title: Troubleshooting
description: Common issues and solutions
---

## Reading the greeter's log

The output of the greeter goes to its own virtual terminal, where cage covers it. To read it, redirect it to a file in the `command` of your greetd configuration:

```toml
command = "dbus-run-session cage -s -d -- /usr/local/bin/my-greeter > /var/cache/tadaima/greeter.log 2>&1"
```

Then switch to a text console with <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>F2</kbd> and look for `JS ERROR` in the file.

## Greeter shows black screen

**Cause 1**: An exception while building the UI.

The window never appears if your component throws. [The log](#reading-the-greeters-log) contains the error.

**Cause 2**: Using `Astal.Window` (`<window>`) instead of `Gtk.ApplicationWindow`.

cage does not support the `wlr-layer-shell` protocol. `Astal.Window` depends
on `gtk4-layer-shell` which requires this protocol. The window is never
displayed and the greeter exits immediately.

**Fix**: Use `Gtk.ApplicationWindow` instead.

## `GREETD_SOCK environment variable is not set`

This variable is set by greetd when it launches the greeter. If you're
testing outside of greetd, it won't be available and every login fails.

**Fix**: Ensure the greeter is launched by greetd, not directly.

## `No session selected`

**Cause**: No `.desktop` files were found in `sessionDirs`.

**Fix**: Check that the directories passed to `createGreeter` exist on your
distribution, see [Usage](/guide/usage/#step-2-initialize-the-greeter-with-creategreeter).
On NixOS, use the NixOS module, which puts the sessions of all enabled compositors into
`/run/current-system/sw/share/wayland-sessions`.

## `Unsupported authentication prompt`

**Cause**: PAM asked for more than a password, for example for a one-time code.

**Fix**: There is none yet, see [Security](/reference/security/#limitations). If your
accounts need a second factor, use a different greeter instead of removing the factor.

## The session starts 5 seconds after logging in

**Cause**: The greeter does not exit after a successful login, so greetd waits
and then kills it.

**Fix**: Pass `onSuccess: () => app.quit()` to `createLoginHandler`.

## Video wallpaper not playing

**Cause**: Missing GStreamer plugins.

Video playback requires GStreamer with appropriate codec plugins.

**Fix (Arch Linux)**:

```sh
sudo pacman -S gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-plugins-ugly gst-libav gst-plugin-va
```

**Fix (NixOS / Nix)**: Add GStreamer packages to `buildInputs`:

```nix
pkgs.gst_all_1.gstreamer
pkgs.gst_all_1.gst-plugins-base
pkgs.gst_all_1.gst-plugins-good
pkgs.gst_all_1.gst-plugins-bad
pkgs.gst_all_1.gst-plugins-ugly
pkgs.gst_all_1.gst-libav
```

## CSS background-image not working

**Cause**: GTK4 CSS `background-image: url()` does not work with absolute
file paths when CSS is loaded via `load_from_string` (which is what
`app.apply_css()` uses internally).

See [GTK issue #5648](https://gitlab.gnome.org/GNOME/gtk/-/issues/5648).

**Fix**: Use `Gtk.Picture` + `Gtk.Overlay` for background images.
