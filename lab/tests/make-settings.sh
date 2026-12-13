#!/bin/sh
# Write this lab folder's settings files from the templates in settings/.
#
# Fills in the lab folder's own path, and the three IDs recorded in entra-ids.env.
# The templates hold made-up example IDs. This script swaps in yours.
# With no real IDs recorded yet it writes only the files that need none.
#
# A settings file that already exists is KEPT, so edits you made to it are safe.
# To write it again from the template, delete it first or run with FORCE=1.
# Nothing here reads or writes the client secret.
set -e
LAB="$(cd "$(dirname "$0")/.." && pwd)"
TPL="$LAB/settings"
EX_TENANT="aaaabbbb-0000-cccc-1111-dddd2222eeee"
EX_BRAIN="00001111-aaaa-2222-bbbb-3333cccc4444"
EX_TOOL="11112222-bbbb-3333-cccc-4444dddd5555"

[ -d "$TPL" ] || { echo "No settings templates found in $TPL" >&2; exit 1; }

# Read one value from entra-ids.env without running the file.
value() { sed -n "s/^$1=//p" "$LAB/entra-ids.env" 2>/dev/null | head -1 | tr -d '\r" '; }
is_id() { printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$'; }

write() { # template name, then the sed arguments
  f="$1"; shift
  [ -f "$TPL/$f" ] || return 0
  if [ -e "$LAB/$f" ] && [ "${FORCE:-0}" != "1" ]; then
    echo "kept $f (it already exists)"
    return 0
  fi
  ( umask 077; sed "$@" "$TPL/$f" > "$LAB/$f" )
  echo "wrote $f"
}

# These two need no IDs of yours: lab keys, and the stand-in sign-in service.
write en-quire.config.yaml -e "s|<lab>|$LAB|g"
write en-quire.standin.config.yaml -e "s|<lab>|$LAB|g"

TENANT="$(value ENTRA_TENANT_ID)"
BRAIN="$(value ENTRA_CLIENT_ID)"
TOOL="$(value ENTRA_CLAUDE_CODE_CLIENT_ID)"

if ! is_id "$TENANT" || ! is_id "$BRAIN" || [ "$TENANT" = "$EX_TENANT" ] || [ "$BRAIN" = "$EX_BRAIN" ]; then
  echo "entra-ids.env does not hold your tenant ID and brain app ID yet, so the two Entra files were not written."
  exit 0
fi
write en-quire.entra.config.yaml -e "s|<lab>|$LAB|g" -e "s|$EX_TENANT|$TENANT|g" -e "s|$EX_BRAIN|$BRAIN|g"

if ! is_id "$TOOL" || [ "$TOOL" = "$EX_TOOL" ]; then
  echo "entra-ids.env does not hold the AI tool's app ID yet, so en-quire.entra-full.config.yaml was not written."
  exit 0
fi
write en-quire.entra-full.config.yaml -e "s|<lab>|$LAB|g" -e "s|$EX_TENANT|$TENANT|g" -e "s|$EX_BRAIN|$BRAIN|g" -e "s|$EX_TOOL|$TOOL|g"
