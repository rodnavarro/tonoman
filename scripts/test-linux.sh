#!/bin/sh
# The Linux lane: one command that runs the unit suite where the Linux-only tests do NOT skip.
#
# Some tests need Linux and root: dropping privileges (`canDrop()` in src/harness/launch.ts, needs `setpriv`),
# real symlinks, file modes (the tools folder: `checksFileMode`, `posix`), and the PowerShell flavour of
# tonomanctl (needs `pwsh`). On a Windows host vitest SKIPS them in silence, and the run still reads green.
# This runs them in a throwaway container as root. The checkout is mounted read-only and copied to /work
# (the host's node_modules are for another system), so nothing is written back to it.
#
#   sh scripts/test-linux.sh                       # the Linux-only set (LINUX_SET below)
#   sh scripts/test-linux.sh src/harness           # a part, by vitest's usual filter
#   sh scripts/test-linux.sh --all                 # every file (the ones that need the test database fail without it)
#   npm run test:linux -- src/tonomanctl-v2-ps1    # the same, through npm
#
# The container has no network after the image is built, except what `npm ci` needs: it installs from the lock file.
# The image (localhost/tonoman-linux-lane) is built once from scripts/Containerfile.linux-lane; set
# TONOMAN_LANE_REBUILD=1 to build it again. A report of the run is written to artifacts/linux-lane/report.json.
set -eu

# Files whose Linux-only blocks skip on Windows or Mac, and need no database. One list, here.
LINUX_SET="src/harness src/v2/worker/turnrunner.test.ts src/v2/worker/job.test.ts src/v2/worker/jobmcp.test.ts src/v2/worker/receiptsfile.test.ts src/tonomanctl src/skills.test.ts src/brains src/receipts"
if [ "${1:-}" = "--all" ]; then shift; set -- "$@"; elif [ "$#" -eq 0 ]; then set -- $LINUX_SET; fi

IMAGE="${TONOMAN_LANE_IMAGE:-localhost/tonoman-linux-lane:1}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${TONOMAN_LANE_OUT:-$SRC/artifacts/linux-lane}"
mkdir -p "$OUT"

# podman on Windows wants the Windows spelling of a host path; cygpath is there under Git Bash.
winp() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

if [ "${TONOMAN_LANE_REBUILD:-}" = 1 ] || ! podman image exists "$IMAGE"; then
  echo "test:linux: building $IMAGE (once)" >&2
  podman build -t "$IMAGE" -f "$(winp "$SRC/scripts/Containerfile.linux-lane")" "$(winp "$SRC/scripts")"
fi

exec podman run --rm --name tonoman-linux-lane \
  -v "$(winp "$SRC"):/src:ro" \
  -v "$(winp "$OUT"):/out" \
  -e CI=1 \
  "$IMAGE" \
  sh -c '
    set -eu
    mkdir -p /work
    for e in /src/* /src/.[!.]*; do
      [ -e "$e" ] || continue
      case "$e" in */node_modules|*/.git|*/artifacts) continue;; esac
      cp -a "$e" /work/
    done
    cd /work
    npm ci --no-audit --no-fund >/tmp/npm-ci.log 2>&1 || { tail -20 /tmp/npm-ci.log; exit 1; }
    # Proof, in the run itself, that the Linux-only blocks are not being skipped.
    [ "$(id -u)" = 0 ] || { echo "test:linux: not root in the container: the blocks would skip" >&2; exit 1; }
    command -v setpriv >/dev/null || { echo "test:linux: no setpriv: the blocks would skip" >&2; exit 1; }
    command -v pwsh >/dev/null || { echo "test:linux: no pwsh: the PowerShell tests would skip" >&2; exit 1; }
    ln -s /work/package.json /tmp/symlink-probe 2>/dev/null || { echo "test:linux: symlinks do not work here" >&2; exit 1; }
    npx vitest run "$@" --reporter=default --reporter=json --outputFile=/out/report.json
  ' sh "$@"
