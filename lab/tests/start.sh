#!/bin/sh
# Start the lab server, or restart it, and KEEP everything: the brain, waiting changes,
# the decisions table and the logs. Use this after changing a settings file.
#
#   CONFIG=<settings file>   which settings file to use. Default: en-quire.entra.config.yaml
#   PRECHECK=1               use a placeholder in place of the client secret
#   WIPE=1                   first put the sample brain back to its first commit and delete
#                            waiting changes, the database and the logs. reset.sh and
#                            start-entra.sh set this. Never set it on a brain you want to keep.
#
# When the settings file uses work-account sign-in, the client secret is read from the
# file entra-client-secret in the lab folder and handed to the server through one
# environment variable. It is never printed.
set -e
# The logs and the database are for this account only.
umask 077
LAB="$(cd "$(dirname "$0")/.." && pwd)"
# Where the code is: DEPT_BRAIN_REPO if set, else the folder above this lab when the lab
# sits inside the code repository, else ~/code/department-brain.
if [ -n "${DEPT_BRAIN_REPO:-}" ]; then
  REPO="$DEPT_BRAIN_REPO"
elif [ -f "$LAB/../packages/en-quire/package.json" ]; then
  REPO="$(cd "$LAB/.." && pwd)"
else
  REPO="$HOME/code/department-brain"
fi
CONFIG="${CONFIG:-en-quire.entra.config.yaml}"
mkdir -p "$LAB/logs" "$LAB/evidence"

[ -f "$LAB/$CONFIG" ] || { echo "Settings file not found: $LAB/$CONFIG. Run: sh tests/make-settings.sh" >&2; exit 1; }
[ -f "$REPO/packages/en-quire/dist/bin.js" ] || { echo "The code is not built in $REPO. Run: npm run build" >&2; exit 1; }

SECRET=""
if grep -Eq '^[[:space:]]*client_secret_env:' "$LAB/$CONFIG"; then
  if [ "${PRECHECK:-0}" = "1" ]; then
    SECRET="placeholder-not-a-real-secret"
  elif [ -s "$LAB/entra-client-secret" ]; then
    SECRET="$(tr -d '\r\n' < "$LAB/entra-client-secret")"
  else
    echo "No client secret yet: expected it in $LAB/entra-client-secret" >&2
    exit 1
  fi
fi

if [ -f "$LAB/server.pid" ]; then kill "$(cat "$LAB/server.pid")" 2>/dev/null || true; rm -f "$LAB/server.pid"; fi
sleep 1

if [ "${WIPE:-0}" = "1" ]; then
  FIRST="$(git -C "$LAB/brain" rev-list --max-parents=0 main | tail -1)"
  git -C "$LAB/brain" checkout --quiet -f main
  git -C "$LAB/brain" reset --quiet --hard "$FIRST"
  git -C "$LAB/brain" clean --quiet -fd
  for b in $(git -C "$LAB/brain" branch --format='%(refname:short)' | grep '^propose/' || true); do
    git -C "$LAB/brain" branch --quiet -D "$b"
  done
  rm -f "$LAB"/enquire.db "$LAB"/enquire.db-* "$LAB"/logs/*.log
fi

NODE_BIN="$(dirname "$(command -v node)")"
cd "$LAB"
if [ -n "$SECRET" ]; then
  nohup env -i PATH="$NODE_BIN:/usr/bin:/bin" HOME="$LAB" LANG=en_GB.UTF-8 DEPT_BRAIN_ENTRA_SECRET="$SECRET" \
    node "$REPO/packages/en-quire/dist/bin.js" --config "$LAB/$CONFIG" \
    >> "$LAB/logs/server.stdout.log" 2>> "$LAB/logs/server.stderr.log" &
else
  nohup env -i PATH="$NODE_BIN:/usr/bin:/bin" HOME="$LAB" LANG=en_GB.UTF-8 \
    node "$REPO/packages/en-quire/dist/bin.js" --config "$LAB/$CONFIG" \
    >> "$LAB/logs/server.stdout.log" 2>> "$LAB/logs/server.stderr.log" &
fi
echo $! > "$LAB/server.pid"
unset SECRET

i=0
while [ $i -lt 30 ]; do
  [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3199/health 2>/dev/null)" = "200" ] && break
  i=$((i + 1)); sleep 0.5
done
if [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3199/health 2>/dev/null)" != "200" ]; then
  echo "The server did not start with $CONFIG. The last lines of logs/server.stderr.log:" >&2
  tail -5 "$LAB/logs/server.stderr.log" >&2 || true
  rm -f "$LAB/server.pid"
  exit 1
fi
echo "server pid $(cat "$LAB/server.pid"), settings $CONFIG, health: $(curl -s http://127.0.0.1:3199/health)"
