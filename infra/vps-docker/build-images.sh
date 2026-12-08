#!/usr/bin/env bash
# Build the SYNAPSE images OFF the shared VPS (ADR-0014). Run on a dev machine
# from anywhere inside the repo:
#
#   bash infra/vps-docker/build-images.sh http://<public-host>:<port> [tree-ish] [platform]
#
# The build context is `git archive <tree-ish>` piped straight into docker, so
# only committed (or, for a tree from `git write-tree`, staged) files can reach
# the image — untracked scratch scripts that hold tokens never do. Nothing is
# written to disk and nothing is built on the VPS.
#
# Produces synapse-app:<tag> and synapse-web:<tag> (also tagged :latest), where
# <tag> is the short id of the tree-ish. Ship them with:
#
#   docker save synapse-app:<tag> synapse-web:<tag> | gzip | ssh <host> 'gunzip | docker load'
set -euo pipefail

PUBLIC_ORIGIN="${1:?usage: build-images.sh <public-origin, e.g. http://203.0.113.10:53010> [tree-ish] [platform]}"
TREEISH="${2:-HEAD}"
PLATFORM="${3:-linux/amd64}"

case "$PUBLIC_ORIGIN" in
  http://* | https://*) ;;
  *) echo "public origin must start with http:// or https://" >&2; exit 1 ;;
esac
PUBLIC_ORIGIN="${PUBLIC_ORIGIN%/}"
# http://host:port -> ws://host:port/sync (https -> wss automatically).
SYNC_WS_URL="ws${PUBLIC_ORIGIN#http}/sync"

cd "$(git rev-parse --show-toplevel)"
TAG="$(git rev-parse --short "$TREEISH")"

for target in app web; do
  echo "==> Building synapse-${target}:${TAG} (${PLATFORM}) for ${PUBLIC_ORIGIN}"
  git archive --format=tar "$TREEISH" | docker buildx build \
    --platform "$PLATFORM" \
    --target "$target" \
    --build-arg "VITE_API_URL=${PUBLIC_ORIGIN}" \
    --build-arg "VITE_SYNC_URL=${SYNC_WS_URL}" \
    -f infra/vps-docker/Dockerfile \
    -t "synapse-${target}:${TAG}" \
    -t "synapse-${target}:latest" \
    --load \
    -
done

echo "==> Built synapse-app:${TAG} and synapse-web:${TAG}"
