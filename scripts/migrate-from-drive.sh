#!/usr/bin/env bash
# One-command migration: copy an existing Cove data folder (e.g. a Google Drive /
# Dropbox / Box synced vault) to a local staging path WITHOUT its transient files,
# then import it into a multi-user server as one account.
#
# Usage:
#   scripts/migrate-from-drive.sh --from "<drive data dir>" --user <name> \
#       --base <server DATA_DIR> [--admin] [--force] [--keep-staging]
#
# Example:
#   scripts/migrate-from-drive.sh \
#     --from "/Users/me/Library/CloudStorage/GoogleDrive-me@x.com/My Drive/Cove" \
#     --user me --base /var/lib/cove --admin
#
# Stop the Cove server before running this. Nothing is re-encrypted — the account
# unlocks with the SAME passphrase. See docs/server-hosting.md.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SCRIPT_DIR/_cove-lib.sh"

FROM="" USER_NAME="" BASE="" ADMIN="" FORCE="" KEEP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="${2:-}"; shift 2 ;;
    --user) USER_NAME="${2:-}"; shift 2 ;;
    --base) BASE="${2:-}"; shift 2 ;;
    --admin) ADMIN="--admin"; shift ;;
    --force) FORCE="--force"; shift ;;
    --keep-staging) KEEP="1"; shift ;;
    -h|--help)
      echo "Usage: scripts/migrate-from-drive.sh --from <drive dir> --user <name> --base <DATA_DIR> [--admin] [--force] [--keep-staging]"
      exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$FROM" ] || [ -z "$USER_NAME" ] || [ -z "$BASE" ]; then
  echo "Error: --from, --user and --base are all required." >&2
  echo "Usage: scripts/migrate-from-drive.sh --from <drive dir> --user <name> --base <DATA_DIR> [--admin] [--force] [--keep-staging]" >&2
  exit 2
fi
if [ ! -d "$FROM" ]; then echo "Error: --from is not a directory: $FROM" >&2; exit 1; fi
if [ ! -f "$FROM/vault.json" ]; then echo "Error: no vault.json in --from ($FROM) — is that the right data folder?" >&2; exit 1; fi

cove_cd_root "$SCRIPT_DIR/.." || exit 1
cove_find_node || exit 1

# Stage a clean copy next to the target base, carrying only the vault files and
# excluding locks / instance.json / the offline viewer / inbox / tmp / cloud
# "conflicted copy" artifacts. Never import straight from the live synced folder.
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/cove-migrate.XXXXXX")"
cleanup() { [ -n "$KEEP" ] || rm -rf "$STAGING"; }
trap cleanup EXIT

echo "Staging a clean copy from: $FROM"
if command -v rsync >/dev/null 2>&1; then
  rsync -a \
    --exclude 'instance.lock' --exclude 'instance.json' --exclude 'datadir.path' \
    --exclude 'meeting-notes-viewer.html' --exclude 'inbox' \
    --exclude '*.tmp' --exclude '*conflicted copy*' --exclude '* (1)*' \
    "$FROM"/ "$STAGING"/
else
  # Fallback without rsync: copy the known-good vault files only.
  cp -p "$FROM/vault.json" "$STAGING/" 2>/dev/null || true
  [ -f "$FROM/index.json.enc" ] && cp -p "$FROM/index.json.enc" "$STAGING/"
  [ -d "$FROM/ws" ] && cp -R "$FROM/ws" "$STAGING/ws"
fi

echo "Importing into account '$USER_NAME' under base: $BASE"
# Run (not exec) so the EXIT trap still cleans up the staging copy. set -e
# propagates a non-zero import status, and the trap fires either way.
# shellcheck disable=SC2086
"$NODE" "$SCRIPT_DIR/import-vault.js" --base "$BASE" --user "$USER_NAME" --from "$STAGING" $ADMIN $FORCE
