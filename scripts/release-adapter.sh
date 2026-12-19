#!/usr/bin/env bash
# Writes the OpsTend adapter of a release: integration/opstend/adapter.yaml with the
# release's version and its image named by digest, so OpsTend installs exactly the image
# that was tried and signed.
#
#   scripts/release-adapter.sh VERSION IMAGE_REF < adapter.yaml > opstend-adapter.yaml
#
# VERSION is X.Y.Z; IMAGE_REF is ghcr.io/grethel-labs/tabletop[:TAG]@sha256:<64 hex>.
# The image line in main is the placeholder :unreleased until the first release, then
# the last released image (copied back after each release, as inference does); either is
# replaced. Fails when the tabletop image or the version line is not there exactly once.
set -euo pipefail

VERSION=${1:?usage: release-adapter.sh VERSION IMAGE_REF}
REF=${2:?usage: release-adapter.sh VERSION IMAGE_REF}

[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "release-adapter: version $VERSION is not X.Y.Z" >&2; exit 2; }
[[ $REF =~ ^ghcr\.io/grethel-labs/tabletop(:[0-9A-Za-z._-]+)?@sha256:[0-9a-f]{64}$ ]] ||
  { echo "release-adapter: $REF is not the tabletop image by digest" >&2; exit 2; }

adapter=$(cat)
image_line='^    image: ghcr\.io/grethel-labs/tabletop(:unreleased|(:[0-9A-Za-z._-]+)?@sha256:[0-9a-f]{64})$'
version_line='^version: "[^"]*"$'
[ "$(grep -c -E "$image_line" <<< "$adapter" || true)" = 1 ] ||
  { echo "release-adapter: the tabletop image line is not there exactly once" >&2; exit 1; }
[ "$(grep -c -E "$version_line" <<< "$adapter" || true)" = 1 ] ||
  { echo "release-adapter: the version line is not there exactly once" >&2; exit 1; }

out=$(sed -E -e "s#$image_line#    image: $REF#" -e "s#$version_line#version: \"$VERSION\"#" <<< "$adapter")
if grep -q ':unreleased' <<< "$out"; then
  echo "release-adapter: :unreleased is still in the adapter" >&2
  exit 1
fi
printf '%s\n' "$out"
