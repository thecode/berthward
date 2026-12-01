#!/bin/bash
# Copies the Home Assistant app's files into a checkout of the app repository.
#
#   store-copy.sh <the app's folder in the app repository> <version> [<change log>]
#
# Home Assistant does not read this repository. It reads the app repository
# (thecode/home-assistant-apps), where each app has a folder with its
# config.yaml and what the app's page shows. This makes that folder a copy of
# the files here: what was there before is removed first, so a file that is
# deleted here goes away there too. The release workflow runs it once the
# image is pushed, because Home Assistant offers `version` from config.yaml as
# soon as it is there and pulls the image with that tag.
#
# The version is not taken from config.yaml here, which only holds a
# placeholder: it is the release's own number (the tag without its "v"), and
# is written into the copy. So the version offered and the image's tag come
# from the same place and cannot differ. The change log, when given, becomes
# the copy's CHANGELOG.md (see changelog.sh).
#
# Only the files Home Assistant uses are copied; the scripts and anything
# else kept here for development stay behind.
set -euo pipefail

USAGE="usage: store-copy.sh <the app folder in the app repository> <version> [<change log>]"
HERE=$(cd "$(dirname "$0")" && pwd)
DEST=${1:?$USAGE}
VERSION=${2:?$USAGE}
CHANGELOG=${3:-}
FILES="config.yaml DOCS.md README.md icon.png logo.png translations"

# The folder is emptied first, so be sure it is an app's folder: one level
# below the top of an app repository.
PARENT=$(dirname "$DEST")
if [ ! -f "$PARENT/repository.yaml" ]; then
  echo "store-copy: $PARENT is not an app repository (no repository.yaml there)" >&2
  exit 1
fi

# The image's tags are made from the same number, in this form.
if ! printf '%s\n' "$VERSION" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$'; then
  echo "store-copy: \"$VERSION\" is not a release number such as 1.2.3 or 1.2.3-beta.4" >&2
  exit 1
fi

# Home Assistant pulls the image; without `image` it would try to build one
# from a Dockerfile that is not there.
if ! grep -q '^image: ' "$HERE/config.yaml"; then
  echo "store-copy: config.yaml names no image" >&2
  exit 1
fi
if [ "$(grep -c '^version: ' "$HERE/config.yaml")" != 1 ]; then
  echo "store-copy: config.yaml must have one version line" >&2
  exit 1
fi
if [ -n "$CHANGELOG" ] && [ ! -s "$CHANGELOG" ]; then
  echo "store-copy: the change log $CHANGELOG is missing or empty" >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"
for f in $FILES; do
  [ -e "$HERE/$f" ] || continue
  cp -r "$HERE/$f" "$DEST/$f"
done
sed -i "s/^version: .*\$/version: \"$VERSION\"/" "$DEST/config.yaml"
if [ -n "$CHANGELOG" ]; then cp "$CHANGELOG" "$DEST/CHANGELOG.md"; fi
echo "copied the app as version $VERSION"
