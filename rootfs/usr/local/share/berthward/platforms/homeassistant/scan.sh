# shellcheck shell=bash
# The Home Assistant scan: what goes under "Detected Environment" in CLAUDE.md.
# Sourced by generate-claude-md.sh. `hactl scan` asks the Supervisor and Home
# Assistant Core and prints the section as Markdown; it makes every name it
# prints safe for the file itself (see md() in ha/hactl.ts), which is what
# clean() does for the Unraid scan.
if HA_SCAN=$("$(dirname "$0")/hactl" scan 2>/dev/null) && [ -n "$HA_SCAN" ]; then
  printf '%s\n' "$HA_SCAN"
else
  echo "_The scan of Home Assistant failed (the Supervisor or Home Assistant Core did not answer), so versions, apps, entities and automations are missing here. Restart the app to retry, or run \`hactl get info\` to check._"
fi
