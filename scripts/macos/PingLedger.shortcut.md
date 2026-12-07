# macOS enforcement: the PingLedger Shortcuts action

`ledger apply --enforce` on macOS runs:

```sh
shortcuts run "PingLedger Mute" --input-path /dev/stdin <<< '{"eventId":"e1","action":"mute",...}'
```

That invokes a Shortcuts action you create once. The action toggles Focus
(Do Not Disturb) on/off according to the `action` field of the JSON payload
the CLI pipes in.

## Create the action (one time)

1. Open the **Shortcuts** app → new shortcut → name it exactly `PingLedger Mute`.
2. Add these actions, in order:
   - **Get Text from Input** (receives the JSON payload from `--input-path`).
   - **Match Text** with a regular expression: `"action"\s*:\s*"mute"` —
     if it matches, continue to *Set Focus*; otherwise fall through.
   - **Set Focus** → Do Not Disturb → **On**.
3. For `defer` / `batch` / `badge-only` you can reuse the same Focus toggle
   (they all suppress interrupts); for `allow` add a second branch that sets
   Focus **Off**.
4. Enable **"Allow Running Without Confirmation"** in the shortcut's details
   so the CLI can run it unattended.

## Verify from the command line

```sh
# List installed shortcuts (the action must appear):
shortcuts list

# Run it with a sample payload:
echo '{"eventId":"e1","action":"mute","reason":"test"}' | \
  shortcuts run "PingLedger Mute" --input-path /dev/stdin
```

If `shortcuts list` shows `PingLedger Mute`, `ledger apply --enforce` will
enforce every recorded decision through it. If the action is missing the CLI
reports the failure per decision instead of failing silently.

## Alternative: pure `shortcuts` + Focus (no Shortcuts app)

If you prefer not to build a shortcut, the CLI's macOS command can be
repointed at any script that toggles Focus, e.g. a `focus` CLI from
https://github.com/sindresorhus/focus or the built-in:

```sh
# Turn Focus on/off directly (macOS 12+):
defaults read com.apple.controlcenter | grep -i focus
```

The RuleHost only requires *some* command that exits 0 on success; swap it in
`apps/cli/src/index.ts` (`buildOsRuleHost`) if you prefer a different tool.