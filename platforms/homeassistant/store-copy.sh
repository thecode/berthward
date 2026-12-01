#!/bin/bash
# Copies the Home Assistant app's files into a checkout of the app repository.
#
#   store-copy.sh <the app's folder in the app repository>
#
# Home Assistant does not read this repository. It reads the app repository
# (thecode/home-assistant-apps), where each app has a folder with its
# config.yaml and what the app's page shows. This makes that folder a copy of
# the files here: what was there before is removed first, so a file that is
# deleted here goes away there too. The release workflow runs it once the
# image is pushed, because Home Assistant offers `version` from config.yaml as
# soon as it is there and pulls the image with that tag.
#
# Only the files Home Assistant uses are copied; this script and anything
# else kept here for development stay behind.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
DEST=${1:?usage: store-copy.sh <the app folder in the app repository>}
FILES="config.yaml DOCS.md README.md CHANGELOG.md icon.png logo.png translations"

# The folder is emptied first, so be sure it is an app's folder: one level
# below the top of an app repository.
PARENT=$(dirname "$DEST")
if [ ! -f "$PARENT/repository.yaml" ]; then
  echo "store-copy: $PARENT is not an app repository (no repository.yaml there)" >&2
  exit 1
fi

# Home Assistant pulls the image; without `image` it would try to build one
# from a Dockerfile that is not there.
if ! grep -q '^image: ' "$HERE/config.yaml"; then
  echo "store-copy: config.yaml names no image" >&2
  exit 1
fi
VERSION=$(sed -n 's/^version: *"\(.*\)"$/\1/p' "$HERE/config.yaml")
if [ -z "$VERSION" ]; then
  echo "store-copy: config.yaml has no version in quotes" >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"
for f in $FILES; do
  [ -e "$HERE/$f" ] || continue
  cp -r "$HERE/$f" "$DEST/$f"
done
echo "$VERSION"
