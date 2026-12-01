#!/bin/bash
# system-health — Home Assistant itself: is it running, healthy and supported,
# how full is the disk, what do the Supervisor and the repairs page report,
# and how old is the last backup.
#
# Quiet when all is well. Otherwise prints what is wrong and exits 1, which
# the bridge posts as an alert (once, then again when the output changes or
# after the reminder interval). For that reason an alert line holds no number
# that changes from run to run.
#
# `/run system-health --report` shows everything the check looked at, with
# the numbers. It changes nothing and exits like a normal run.
#
# The lines are written for `"highlight": "diff"` in task.json: Discord shows
# a line that starts with "+" in green and one that starts with "-" in red.
# 🔴 marks a fault and 🟡 a warning; faults come first.

# ── Limits ───────────────────────────────────────────────────────────────────
DISK_WARN=85        # percent of the disk in use: a warning from here
DISK_FAULT=95       # and a fault from here
BACKUP_MAX_DAYS=7   # the newest backup may be this old; 0 = do not look at backups

# ── Arguments ────────────────────────────────────────────────────────────────
# Only `/run system-health <words>` passes any; a scheduled run has none.
report=false
for arg in "$@"; do
  case "$arg" in
    --report) report=true ;;
    *) echo "system-health: unknown argument $arg. The only one is --report."; exit 2 ;;
  esac
done

faults=()     # what a normal run prints, first
warnings=()   # and second
shown=()      # everything looked at: what --report prints

# note <ok|warn|fault> <line for --report> [line for an alert, if it differs]
note() {
  case "$1" in
    ok) shown+=("+ $2") ;;
    warn) shown+=("- 🟡 $2"); warnings+=("- 🟡 ${3:-$2}") ;;
    fault) shown+=("- 🔴 $2"); faults+=("- 🔴 ${3:-$2}") ;;
  esac
}

# jq joins the fields of a line with the unit separator (character 31): unlike
# a tab, the shell keeps an empty field between two of them.

# ── The system ───────────────────────────────────────────────────────────────
# Only the answer itself is read (2>/dev/null): a note such as "… and 3 more"
# comes on the other stream, and would not be JSON.
if ! info=$(hactl get info --json 2>/dev/null) || ! jq -e '.info' >/dev/null 2>&1 <<<"$info"; then
  echo "- 🔴 The Supervisor did not answer, so nothing could be checked:"
  hactl get info 2>&1 | head -n 5
  exit 1
fi
IFS=$'\x1f' read -r state supported healthy core used total < <(
  jq -r '[.info.state, .info.supported, .supervisor.healthy, .core.version, .host.disk_used, .host.disk_total] | map(. // "" | tostring) | join([31] | implode)' <<<"$info"
)

if [ "$state" = running ]; then note ok "System: running, Home Assistant Core $core"; else note fault "System: state is \"$state\", not running"; fi
if [ "$healthy" = true ]; then note ok "Supervisor: healthy"; else note fault "Supervisor: not healthy"; fi
if [ "$supported" = true ]; then note ok "Installation: supported"; else note warn "Installation: not supported"; fi

percent=$(awk -v u="$used" -v t="$total" 'BEGIN { if (t > 0) printf "%d", u * 100 / t; else print -1 }')
if [ "$percent" -lt 0 ]; then
  note warn "Disk: its size could not be read"
elif [ "$percent" -ge "$DISK_FAULT" ]; then
  note fault "Disk: $percent% used ($used of $total GB)" "Disk: $DISK_FAULT% or more is used"
elif [ "$percent" -ge "$DISK_WARN" ]; then
  note warn "Disk: $percent% used ($used of $total GB)" "Disk: $DISK_WARN% or more is used"
else
  note ok "Disk: $percent% used ($used of $total GB)"
fi

# ── What the Supervisor reports ──────────────────────────────────────────────
# A suggestion is the Supervisor's proposal for one of its issues, not a
# problem of its own.
if issues=$(hactl list issues --json --limit 0 2>/dev/null) && jq -e 'type == "array"' >/dev/null 2>&1 <<<"$issues"; then
  count=0
  while IFS=$'\x1f' read -r kind type context reference; do
    [ -n "$kind" ] || continue
    count=$((count + 1))
    line="Supervisor: $kind: $type${context:+ ($context${reference:+, $reference})}"
    if [ "$kind" = unhealthy ]; then note fault "$line"; else note warn "$line"; fi
  done < <(jq -r '.[] | select(.kind != "suggestion") | [.kind, .type, .context // "", .reference // ""] | map(tostring) | join([31] | implode)' <<<"$issues")
  [ "$count" -gt 0 ] || note ok "Supervisor: reports no issues"
else
  note warn "Supervisor: its issues could not be read"
fi

# ── Repairs (Settings → System → Repairs) ────────────────────────────────────
# Ones you chose to ignore there are left out.
if repairs=$(hactl list repairs --json --limit 0 2>/dev/null) && jq -e 'type == "array"' >/dev/null 2>&1 <<<"$repairs"; then
  count=0
  while IFS=$'\x1f' read -r severity domain issue; do
    [ -n "$domain" ] || continue
    count=$((count + 1))
    case "$severity" in
      critical | error) note fault "Repair: $domain: $issue" ;;
      *) note warn "Repair: $domain: $issue" ;;
    esac
  done < <(jq -r '.[] | select(.ignored != "yes") | [.severity // "", .domain // "", .issue // ""] | map(tostring) | join([31] | implode)' <<<"$repairs")
  [ "$count" -gt 0 ] || note ok "Repairs: none waiting"
else
  note fault "Home Assistant Core did not answer (the repairs could not be read)"
fi

# ── The last backup ──────────────────────────────────────────────────────────
if [ "$BACKUP_MAX_DAYS" -gt 0 ]; then
  if backups=$(hactl list backups --json --limit 1 2>/dev/null) && jq -e 'type == "array"' >/dev/null 2>&1 <<<"$backups"; then
    IFS=$'\x1f' read -r when name < <(jq -r '.[0] // {} | [.date // "", .name // ""] | map(tostring) | join([31] | implode)' <<<"$backups")
    if [ -z "$when" ]; then
      note warn "Backup: there is none"
    elif ! taken=$(date -d "$when" +%s 2>/dev/null); then
      note warn "Backup: the date of the last one could not be read"
    else
      days=$(( ($(date +%s) - taken) / 86400 ))
      if [ "$days" -gt "$BACKUP_MAX_DAYS" ]; then
        note warn "Backup: the last one is $days days old ($when, $name)" "Backup: the last one is more than $BACKUP_MAX_DAYS days old ($when, $name)"
      else
        note ok "Backup: the last one is from $when ($name)"
      fi
    fi
  else
    note warn "Backup: the list could not be read"
  fi
fi

# ── The answer ───────────────────────────────────────────────────────────────
problems=("${faults[@]}" "${warnings[@]}")
if $report; then
  printf '%s\n' "${shown[@]}"
  [ ${#problems[@]} -eq 0 ] && exit 0
  exit 1
fi

[ ${#problems[@]} -eq 0 ] && exit 0
printf '%s\n' "${problems[@]}"
exit 1
