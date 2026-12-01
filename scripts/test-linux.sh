#!/bin/sh
# The Linux lane: one command that runs the unit suite where the Linux-only tests do NOT skip.
#
# Some tests need Linux and root: dropping privileges (`canDrop()` in src/harness/launch.ts, needs `setpriv`),
# real symlinks, file modes (the tools folder: `checksFileMode`, `posix`), and the PowerShell flavour of
# tonomanctl (needs `pwsh`). On a Windows host vitest SKIPS them in silence, and the run still reads green.
# This runs them in a throwaway container as root. The checkout is mounted read-only and copied to /work
# (the host's node_modules are for another system), so nothing is written back to it.
#
#   sh scripts/test-linux.sh                       # the Linux-only set (LINUX_SET in scripts/linux-lane-run.sh)
#   sh scripts/test-linux.sh src/harness           # a part, by vitest's usual filter
#   sh scripts/test-linux.sh --all                 # every file (the ones that need the test database fail without it)
#   npm run test:linux -- src/tonomanctl-v2-ps1    # the same, through npm
#
# The container has network access: `npm ci` installs from the lock file. Nothing else uses it.
# The image (localhost/tonoman-linux-lane) is built once from scripts/Containerfile.linux-lane; set
# TONOMAN_LANE_REBUILD=1 to build it again. A report of the run is written to artifacts/linux-lane/report.json.
# What runs inside is scripts/linux-lane-run.sh, the same file the `linux-lane` workflow runs on a CI runner.
set -eu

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
  -e CI=1 -e LANE_OUT=/out \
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
    exec sh scripts/linux-lane-run.sh "$@"
  ' sh "$@"
