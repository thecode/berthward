#!/bin/bash
# Prints the change log of the Home Assistant app, from the release notes.
#
#   changelog.sh <releases.json> <version being released> [<entries to keep>]
#
# Home Assistant shows CHANGELOG.md from the app's folder on the app's page
# and when it offers an update. There is no such file here: the release
# workflow writes it with this and hands it to store-copy.sh. releases.json
# is the answer of GitHub's "list releases" call.
#
# One entry per published release, newest first, starting with the first
# release that ran on Home Assistant (FIRST below); older ones were for Unraid
# only. As in the Unraid template, only what a user notices is taken over:
# breaking changes, new features, bug fixes and enhancements. Maintenance,
# documentation and dependency updates stay out, and the pull request number
# and the author are dropped from each line. A breaking change is marked.
#
# The release being made always has an entry, also when GitHub does not list
# it (a tag pushed without a release). The change log is cut to its newest
# entries (ten unless told otherwise); the full history is on the releases
# page.
set -euo pipefail

USAGE="usage: changelog.sh <releases.json> <version being released> [<entries to keep>]"
RELEASES=${1:?$USAGE}
VERSION=${2:?$USAGE}
KEEP=${3:-10}
FIRST=${CHANGELOG_FIRST:-0.2.0-beta.1}
case "$KEEP" in '' | *[!0-9]* | 0) echo "changelog: entries to keep must be a number above 0" >&2; exit 1 ;; esac

jq -r --arg version "${VERSION#v}" --arg first "$FIRST" --argjson keep "$KEEP" '
  def shown: test("Breaking changes|New features|Bug fixes|Enhancements");
  def lines:
    (.body // "") | gsub("\r"; "") | split("\n")
    | reduce .[] as $line ({on: false, breaking: false, out: []};
        if $line | startswith("## ") then .on = ($line | shown) | .breaking = ($line | test("Breaking changes"))
        elif .on and ($line | startswith("- ")) then
          .breaking as $breaking
          | .out += [$line | sub("^- (#[0-9]+ - )?"; "") | sub(" \\(@.*\\)\\s*$"; "")
                     | if $breaking then "- **Breaking:** " + . else "- " + . end]
        else . end)
    | .out;
  (map(select((.draft | not) and .published_at != null)) | sort_by(.published_at) | reverse) as $published
  | ($published | map(select(.tag_name == "v" + $first)) | .[0].published_at) as $from
  | [$published[] | select($from != null and .published_at >= $from)
     | {version: (.tag_name | ltrimstr("v")), lines: lines}] as $entries
  | (if ($entries | map(.version) | index($version)) then $entries
     else [{version: $version, lines: null}] + $entries end)
  | .[:$keep][]
  | "## \(.version)",
    "",
    (if .lines == null then "- The notes of this release are on the releases page."
     elif (.lines | length) > 0 then .lines[]
     else "- Maintenance only, nothing changes in use." end),
    ""
' "$RELEASES"
echo "The full history: https://github.com/thecode/berthward/releases"
