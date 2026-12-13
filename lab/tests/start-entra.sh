#!/bin/sh
# Reset the lab and start it in a work-account mode. Like reset.sh, this puts the sample
# brain back to its first commit and deletes waiting changes, the database and the logs.
# For tests only. To restart and keep everything, use start.sh.
#
#   CONFIG=en-quire.entra.config.yaml        people sign in with a work account (default)
#   CONFIG=en-quire.entra-full.config.yaml   AI tools sign in through Entra too (no lab keys)
#   CONFIG=en-quire.standin.config.yaml      the stand-in sign-in service, for the refusal check
#   PRECHECK=1                               use a placeholder in place of the client secret
set -e
LAB="$(cd "$(dirname "$0")/.." && pwd)"
WIPE=1 sh "$LAB/tests/start.sh"
