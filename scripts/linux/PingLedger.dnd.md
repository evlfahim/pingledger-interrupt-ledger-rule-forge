# Linux enforcement: KDE / dbus Do-Not-Disturb

`ledger apply --enforce` on Linux runs:

```sh
gdbus call --session --dest org.kde.KWin --object-path /org/kde/KWin \
  --method org.kde.KWin.ScreenBeam2.SetDoNotDisturb true
```

That toggles KDE's Do-Not-Disturb. On other desktops the same idea applies
through the notification daemon's DND interface.

## Verify from the command line

```sh
# KDE: toggle DND on, then off.
gdbus call --session --dest org.kde.KWin --object-path /org/kde/KWin \
  --method org.kde.KWin.ScreenBeam2.SetDoNotDisturb true
gdbus call --session --dest org.kde.KWin --object-path /org/kde/KWin \
  --method org.kde.KWin.ScreenBeam2.SetDoNotDisturb false

# GNOME: use the notification daemon's DND property (varies by shell version).
gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
  --method org.gnome.Shell.Eval 'global.messageTray?.client?.sync?' 2>/dev/null || true

# Any daemon: notify-send still works for digest delivery.
notify-send "PingLedger digest" "Slack/#general: 3 new mentions"
```

If `gdbus` is unavailable or the DND method is missing, the CLI reports the
enforcement failure per decision instead of failing silently.