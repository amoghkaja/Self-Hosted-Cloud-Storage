#!/usr/bin/env bash
# Tells the app how a backup went, for Admin → Overview → Health and the admins' notifications.
# scripts/backup.sh does this by itself. Run it from any other backup you make of this server, over
# ssh if that runs on another computer:
#
#   ./scripts/backup-report.sh ok --name my-nas
#   ./scripts/backup-report.sh failed --name my-nas --problem "The disk is full"
#
#   --name NAME       which backup this is (letters, digits, . _ -); each is shown on its own
#   --covers WHAT     everything (the default: files and database), or database
#   --problem TEXT    with failed: what went wrong, in a few words
set -euo pipefail

cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib.sh
. scripts/lib.sh

usage() { sed -n '2,12p' scripts/backup-report.sh >&2; exit 2; }

RESULT=${1:-}
[[ "$RESULT" == ok || "$RESULT" == failed ]] || usage
shift
NAME=backup COVERS=everything PROBLEM=
while [[ $# -gt 0 ]]; do
  [[ $# -ge 2 ]] || usage
  case "$1" in
    --name) NAME=$2 ;;
    --covers) COVERS=$2 ;;
    --problem) PROBLEM=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$ ]] || { echo "Not a name for a backup: $NAME" >&2; exit 2; }
[[ "$COVERS" == everything || "$COVERS" == database ]] || usage

load_env deploy/.env
enter_shared "${STORAGE_ROOT:-/srv/familycloud}" backup \
  || { echo "Can't use ${STORAGE_ROOT:-/srv/familycloud}/cache/backup" >&2; exit 1; }

# As a JSON string: control characters become spaces, and \ and " are escaped.
PROBLEM=$(printf '%s' "${PROBLEM:0:200}" | tr '\000-\037\177' ' ' | sed 's/[\\"]/\\&/g')
# How the last one that worked and the last one that didn't went are kept side by side.
printf '{"format":1,"at":"%s","covers":"%s","problem":"%s"}\n' \
  "$(date -u +%FT%TZ)" "$COVERS" "$PROBLEM" | publish "$NAME.$RESULT.json" \
  || { echo "Can't write to $PWD" >&2; exit 1; }
