#!/usr/bin/env bash
# Keep a copy of the newest database dump off the host (ADR-0014 addendum).
# Run on YOUR machine, not on the host:
#
#   bash infra/vps-docker/pull-backup.sh <ssh-host> [local-dir]
#
# Copies the newest /opt/synapse/backups/synapse_prod-*.dump (written by
# backup.sh) into local-dir (default ~/synapse-backups, 700/600) and keeps it
# only if its SHA-256 matches the host's. The newest SYNAPSE_PULL_KEEP copies
# (default 14) stay; older ones are deleted. The host is only read.
#
# The dump holds every workspace's content and the password hashes: keep
# local-dir on an encrypted disk and out of any synced or shared folder.
set -euo pipefail

HOST="${1:?usage: pull-backup.sh <ssh-host> [local-dir]}"
DEST="${2:-$HOME/synapse-backups}"
KEEP="${SYNAPSE_PULL_KEEP:-14}"
REMOTE_DIR=/opt/synapse/backups
NAME_RE='^synapse_prod-[0-9]{8}-[0-9]{6}\.dump$'

case "$KEEP" in
  '' | *[!0-9]* | 0) echo "SYNAPSE_PULL_KEEP must be a positive integer" >&2; exit 1 ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# One line from the host: "<sha256>  <file name>" for its newest dump.
LINE="$(ssh -o BatchMode=yes "$HOST" "cd $REMOTE_DIR && f=\$(ls -1 | grep -E '$NAME_RE' | sort -r | head -n 1) && [ -n \"\$f\" ] && sha256sum \"\$f\"")" \
  || { echo "pull failed: no dump found in $HOST:$REMOTE_DIR" >&2; exit 1; }
WANT="${LINE%% *}"
NAME="${LINE##* }"

# The name comes from the host: use it only if it is exactly what backup.sh writes.
printf '%s\n' "$NAME" | grep -Eq "$NAME_RE" || { echo "pull failed: unexpected file name from host" >&2; exit 1; }
printf '%s\n' "$WANT" | grep -Eq '^[0-9a-f]{64}$' || { echo "pull failed: unexpected checksum from host" >&2; exit 1; }

mkdir -p "$DEST"
chmod 700 "$DEST"
umask 077

OUT="$DEST/$NAME"
if [ -f "$OUT" ] && [ "$(sha256_of "$OUT")" = "$WANT" ]; then
  echo "pull ok: $NAME is already here and matches the host"
else
  TMP="$OUT.partial"
  trap 'rm -f "$TMP"' EXIT
  ssh -o BatchMode=yes "$HOST" "cat $REMOTE_DIR/$NAME" > "$TMP"
  GOT="$(sha256_of "$TMP")"
  [ "$GOT" = "$WANT" ] || { echo "pull failed: checksum mismatch for $NAME" >&2; exit 1; }
  mv "$TMP" "$OUT"
  trap - EXIT
  echo "pull ok: $NAME ($(du -h "$OUT" | cut -f1), SHA-256 matches the host)"
fi

# Retention: newest $KEEP stay. Only names backup.sh produces are ever deleted.
find "$DEST" -maxdepth 1 -type f -name 'synapse_prod-*.dump' | sort -r \
  | tail -n "+$((KEEP + 1))" | while IFS= read -r old; do
  rm -f -- "$old"
  echo "pruned $(basename "$old")"
done

echo "kept in $DEST (newest $KEEP)"
