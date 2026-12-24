# NixOS module for tadaima greeter.
#
# Configures greetd to launch a user-provided greeter binary inside cage.
#
# Launch chain: greetd → dbus-run-session → cage → greeter binary
#
# Usage in NixOS configuration:
#   imports = [ tadaima.nixosModules.default ];
#   services.tadaima = {
#     enable = true;
#     package = myGreeterDerivation;
#   };
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.tadaima;
in
{
  options.services.tadaima = {
    enable = lib.mkEnableOption "tadaima greetd greeter";

    package = lib.mkOption {
      type = lib.types.package;
      description = "The bundled greeter binary package (built with `ags bundle`).";
    };

    cachePath = lib.mkOption {
      type = lib.types.str;
      default = "/var/cache/tadaima";
      description = ''
        Directory to create for the greeter state cache (user/session persistence).
        It must contain the `cachePath` file that the greeter passes to `createGreeter`.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    # The greetd NixOS module automatically creates the `greeter` system user
    # and sets default VT to 1. Neither `user` nor `vt` need to be specified.
    #
    # dbus-run-session: provides a D-Bus session bus required by GTK4 and
    # tadaima's greetd IPC.
    #
    # cage: minimal Wayland kiosk compositor. Used instead of Hyprland because
    # greeter uses Gtk.ApplicationWindow (not Astal.Window which requires
    # wlr-layer-shell). cage runs the greeter as a single, maximized application.
    # Flags: -s (permit VT switching), -d (don't draw client side decorations when possible)
    services.greetd = {
      enable = true;
      settings.default_session.command = "${pkgs.dbus}/bin/dbus-run-session ${lib.getExe pkgs.cage} -s -d -- ${cfg.package}/bin/greeter";
    };

    # Expose the sessions of all enabled compositors and desktops under
    # /run/current-system/sw/share/wayland-sessions. Most of their modules only
    # register the session with NixOS, which would leave the greeter without any.
    environment.systemPackages = [ config.services.displayManager.sessionData.desktops ];
    environment.pathsToLink = [ "/share/wayland-sessions" ];

    # Cache directory owned by the greeter user for state persistence.
    systemd.tmpfiles.rules = [
      "d ${cfg.cachePath} 0755 greeter greeter -"
    ];
  };
}

