# shellcheck shell=bash
# Home Assistant start step, sourced by the entrypoint before it reads any
# setting. The Supervisor hands an app its settings as a file and its storage
# as two folders; this turns them into the variables and the paths the rest of
# the start script uses on every platform.

# ── Storage ──────────────────────────────────────────────────────────────────
# /data is the app's private folder: kept across updates and part of its
# backup. /config is the app's own config folder, which the user can also
# reach from Home Assistant. Claude's home goes into the first, the workspace
# (CLAUDE.md, tasks, notes) into the second.
mkdir -p /data/home /config
link_dir() {
  [ -L "$1" ] || { rm -rf "$1"; ln -s "$2" "$1"; }
}
link_dir /root /data/home
link_dir /workspace /config
cd /workspace || exit 1

# ── Settings ─────────────────────────────────────────────────────────────────
# One variable per option, under the name the Unraid template gives it. An
# option that is empty or missing leaves its variable unset, so the defaults
# further down apply.
OPTIONS=/data/options.json
option() {
  local value
  value=$(jq -r --arg k "$2" 'if has($k) and .[$k] != null then .[$k] | tostring else empty end' "$OPTIONS" 2>/dev/null || true)
  [ -z "$value" ] || export "$1=$value"
}
if [ -f "$OPTIONS" ]; then
  option CLAUDE_LANG language
  option REMOTE_CONTROL_NAME remote_control_name
  option ANTHROPIC_API_KEY anthropic_api_key
  option INTERACTIVE_SESSION interactive_session
  option CONTINUE resume_conversation
  option DISCORD_BOT_TOKEN discord_bot_token
  option DISCORD_ALLOWED_USERS discord_allowed_users
  option DISCORD_CHANNELS discord_channels
  option DISCORD_REQUIRE_MENTION discord_require_mention
  option DISCORD_ALERT_CHANNEL discord_alert_channel
  option BRIDGE_APPROVAL_TIMEOUT discord_approval_timeout
  option BRIDGE_RUN_TIMEOUT discord_run_timeout
  option BRIDGE_MODEL discord_model
  option WEB_TERMINAL web_terminal
  option WEB_PASSWORD web_password
  option WEB_SESSION_HOURS web_session_hours
  option WEB_INGRESS_APPROVAL panel_discord_approval
fi

# The Claude session as a panel in the sidebar: served through ingress on this
# port, to the Supervisor only (see config.yaml and bridge/web.ts).
export WEB_INGRESS_PORT=7683

# The Supervisor's token opens Home Assistant's whole API, changes included.
# It goes into a file that only `hactl` reads, and out of the environment, so
# Claude and what it starts do not inherit it. Reading the file is refused
# (settings.json) and a command that names it asks first (claude-guard). Like
# the bot token, this is not a boundary: the token stays in the container's
# configuration and in the environment of anything `docker exec` starts.
mkdir -p /run/berthward
(umask 077 && printf '%s' "${SUPERVISOR_TOKEN:-}" > /run/berthward/supervisor-token)
unset SUPERVISOR_TOKEN
