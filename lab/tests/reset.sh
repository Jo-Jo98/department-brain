#!/bin/sh
# Reset the lab to its starting state and start the server with the fixed lab keys.
# Puts the sample brain back to its first commit and deletes waiting changes, the
# database and the logs. For tests only. To restart and keep everything, use start.sh.
set -e
LAB="$(cd "$(dirname "$0")/.." && pwd)"
WIPE=1 CONFIG=en-quire.config.yaml sh "$LAB/tests/start.sh"
echo "brain at: $(git -C "$LAB/brain" log --oneline -1), branches: $(git -C "$LAB/brain" branch | wc -l | tr -d ' ')"
