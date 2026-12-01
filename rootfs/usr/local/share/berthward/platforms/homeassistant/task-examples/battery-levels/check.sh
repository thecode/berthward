#!/bin/bash
# battery-levels — every battery sensor in Home Assistant (a sensor with the
# device class "battery" that reports a percentage).
#
# Quiet when every battery is above the limits. Otherwise prints the low ones
# and exits 1, which the bridge posts as an alert (once, then again when the
# output changes or after the reminder interval). An alert line names the
# limit a battery is under, not its percentage: the percentage drops a little
# every day, and each drop would count as a new alert.
#
# `/run battery-levels --report` shows every battery with its percentage,
# lowest first, and the ones that give no reading. It changes nothing and
# exits like a normal run.
#
# The lines are written for `"highlight": "diff"` in task.json: Discord shows
# a line that starts with "+" in green and one that starts with "-" in red.
# 🔴 marks a fault and 🟡 a warning; faults come first.
#
# It is one question to Home Assistant, asked as a template. That is the way
# to ask about many entities at once in a script of your own.

# ── Limits ───────────────────────────────────────────────────────────────────
LOW=20     # percent: a warning below this
EMPTY=10   # percent: a fault below this
# A sensor that is "unavailable" or "unknown" has often lost its device, and a
# flat battery is one reason for that. It is also what a phone that left the
# house looks like, so by default such a sensor is only listed in --report.
ALERT_NO_READING=false

# ── Arguments ────────────────────────────────────────────────────────────────
# Only `/run battery-levels <words>` passes any; a scheduled run has none.
report=false
for arg in "$@"; do
  case "$arg" in
    --report) report=true ;;
    *) echo "battery-levels: unknown argument $arg. The only one is --report."; exit 2 ;;
  esac
done

# One line per sensor: state, entity id, name. A "|" in a name would split
# the line in the wrong place, so it is taken out.
TEMPLATE="{% for s in states.sensor if s.attributes.device_class == 'battery' and s.attributes.unit_of_measurement == '%' %}{{ s.state }}|{{ s.entity_id }}|{{ s.name | replace('|', ' ') }}
{% endfor %}"

if ! batteries=$(hactl template "$TEMPLATE" 2>&1); then
  echo "- 🔴 Home Assistant did not answer, so no battery could be checked:"
  head -n 5 <<<"$batteries"
  exit 1
fi

faults=()
warnings=()
fine=()
silent=()
while IFS='|' read -r level entity name; do
  [ -n "$entity" ] || continue
  label="$name ($entity)"
  if ! [[ "$level" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
    silent+=("$label: no reading ($level)")
    continue
  fi
  whole=${level%.*}
  if [ "$whole" -lt "$EMPTY" ]; then
    faults+=("$whole|$label")
  elif [ "$whole" -lt "$LOW" ]; then
    warnings+=("$whole|$label")
  else
    fine+=("$whole|$label")
  fi
done <<<"$batteries"

# lowest <lines of "percent|label">: the same lines, lowest percentage first
lowest() { [ $# -eq 0 ] || printf '%s\n' "$@" | sort -t'|' -k1,1n -k2; }

if $report; then
  total=$(( ${#faults[@]} + ${#warnings[@]} + ${#fine[@]} + ${#silent[@]} ))
  if [ "$total" -eq 0 ]; then
    echo "  No battery sensors found (sensors with the device class \"battery\" that report %)."
    exit 0
  fi
  lowest "${faults[@]}" | while IFS='|' read -r n label; do echo "- 🔴 $label: $n%"; done
  lowest "${warnings[@]}" | while IFS='|' read -r n label; do echo "- 🟡 $label: $n%"; done
  lowest "${fine[@]}" | while IFS='|' read -r n label; do echo "+ $label: $n%"; done
  for line in "${silent[@]}"; do
    if $ALERT_NO_READING; then echo "- 🟡 $line"; else echo "  $line"; fi
  done
  echo
  echo "  Limits: warning below $LOW%, fault below $EMPTY%."
fi

problems=0
if ! $report; then
  # By name, not by percentage: the order must not change as batteries drain.
  for line in "${faults[@]}"; do echo "- 🔴 ${line#*|}: below $EMPTY%"; done | sort
  for line in "${warnings[@]}"; do echo "- 🟡 ${line#*|}: below $LOW%"; done | sort
  if $ALERT_NO_READING; then for line in "${silent[@]}"; do echo "- 🟡 $line"; done | sort; fi
fi
problems=$(( ${#faults[@]} + ${#warnings[@]} ))
if $ALERT_NO_READING; then problems=$(( problems + ${#silent[@]} )); fi
[ "$problems" -eq 0 ] && exit 0
exit 1
