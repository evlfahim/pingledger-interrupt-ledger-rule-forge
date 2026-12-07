# Windows enforcement: registry suppression flag

`ledger apply --enforce` on Windows runs:

```powershell
powershell -NoProfile -Command "Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -Name mute -Value 1"
```

That writes a per-action suppression flag into the current user's registry.
Undo (`ledger undo`) re-runs the same command with `allow` / value `0`, so
every enforcement is reversible.

## Verify from the command line

```powershell
# Write the flag:
powershell -NoProfile -Command "Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -Name mute -Value 1"

# Read it back:
powershell -NoProfile -Command "Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -Name mute"

# Clear it (undo):
powershell -NoProfile -Command "Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -Name mute -Value 0"
```

If PowerShell is unavailable the CLI reports the enforcement failure per
decision instead of failing silently.