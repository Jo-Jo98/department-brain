#!/bin/sh
# Save the client secret from the clipboard into the file the start scripts read.
#
# How to use it, in this order:
#   1. Type "sh tests/save-secret.sh" in the terminal. Do NOT press Return yet.
#   2. In the portal, copy the secret's Value.
#   3. Come back to the terminal and press Return.
# That order matters: copying a command after the secret would replace the secret
# on the clipboard.
#
# The secret is never printed. The file is readable by you only and is kept out of
# Time Machine backups. The clipboard is cleared afterwards. If the clipboard does not
# look like a client secret, nothing is saved and nothing is cleared.
set -e
LAB="$(cd "$(dirname "$0")/.." && pwd)"
FILE="$LAB/entra-client-secret"
command -v pbpaste >/dev/null 2>&1 || { echo "This helper needs macOS (pbpaste and pbcopy)." >&2; exit 1; }

CLIP="$(pbpaste | tr -d '\r\n')"
LEN=${#CLIP}
BAD=""
case "$CLIP" in
  *[[:space:]]*) BAD="it holds spaces, so it looks like a command or a sentence" ;;
esac
if [ -z "$BAD" ] && printf '%s' "$CLIP" | grep -Eq '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$'; then
  BAD="it looks like the Secret ID. Copy the Value column, not the Secret ID"
fi
if [ -z "$BAD" ] && { [ "$LEN" -lt 20 ] || [ "$LEN" -gt 200 ]; }; then
  BAD="it is $LEN characters long, and a client secret is about 40"
fi
if [ -n "$BAD" ]; then
  unset CLIP
  echo "Not saved. The clipboard does not look like a client secret: $BAD." >&2
  echo "Copy the secret's Value in the portal, then run this again." >&2
  exit 1
fi

( umask 077; printf '%s' "$CLIP" > "$FILE" )
unset CLIP
pbcopy < /dev/null
tmutil addexclusion "$FILE" 2>/dev/null || echo "Note: the file could not be excluded from Time Machine."
echo "saved: $LEN characters, permissions $(ls -l "$FILE" | cut -c1-10)"
echo "The clipboard has been cleared."
