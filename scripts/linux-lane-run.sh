#!/bin/sh
# The inside of the Linux lane: what runs once there is Linux, root, setpriv, pwsh and symlinks, in the current folder (the repository root, dependencies installed).
# Two callers, one source: `scripts/test-linux.sh` (a throwaway container, for a laptop) and the `linux-lane` workflow (the runner itself, as root with sudo).
#
#   sh scripts/linux-lane-run.sh                 # the Linux-only set (LINUX_SET below)
#   sh scripts/linux-lane-run.sh src/harness     # a part, by vitest's usual filter
#   sh scripts/linux-lane-run.sh --all           # every file (the ones that need the test database fail without it)
#
# A report of the run goes to $LANE_OUT/report.json (default artifacts/linux-lane).
set -eu

# Files whose Linux-only blocks skip on Windows or Mac, and need no database. One list, here.
LINUX_SET="src/harness src/v2/worker/turnrunner.test.ts src/v2/worker/job.test.ts src/v2/worker/jobmcp.test.ts src/v2/worker/receiptsfile.test.ts src/tonomanctl src/skills.test.ts src/brains src/receipts"
if [ "${1:-}" = "--all" ]; then shift; elif [ "$#" -eq 0 ]; then set -- $LINUX_SET; fi

OUT="${LANE_OUT:-artifacts/linux-lane}"
mkdir -p "$OUT"

# Proof, in the run itself, that the Linux-only blocks are not being skipped.
[ "$(id -u)" = 0 ] || { echo "linux lane: not root: the blocks would skip" >&2; exit 1; }
command -v setpriv >/dev/null || { echo "linux lane: no setpriv: the blocks would skip" >&2; exit 1; }
command -v pwsh >/dev/null || { echo "linux lane: no pwsh: the PowerShell tests would skip" >&2; exit 1; }
probe="$(mktemp -d)"
ln -s "$PWD/package.json" "$probe/link" 2>/dev/null || { echo "linux lane: symlinks do not work here" >&2; exit 1; }
rm -rf "$probe"

exec npx vitest run "$@" --reporter=default --reporter=json --outputFile="$OUT/report.json"
