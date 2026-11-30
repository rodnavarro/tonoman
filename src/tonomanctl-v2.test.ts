// tonomanctl for the v2 runtime, bash flavour (docs/v2/tonomanctl.md). The tests are in tonomanctl-v2.suite.ts, written once for both flavours.
// A fake podman on the PATH records what it is asked to do and keeps a little state. Needs bash (Git Bash on Windows).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { defineTonomanctlSuite } from "./tonomanctl-v2.suite";

const SCRIPT = path.resolve(__dirname, "../build/tonomanctl/tonomanctl-v2.sh");
// Git's usr/bin/bash, not bin/bash: the latter is a launcher that re-attaches a console and can hang under a test runner.
const bash = process.platform === "win32" ? "C:/Program Files/Git/usr/bin/bash.exe" : "bash";

/** A fake podman. It logs its arguments, keeps state in $PODMAN_STATE, and keeps what `secret create` read from its stdin. */
const FAKE_PODMAN = `#!/usr/bin/env bash
S="$PODMAN_STATE"
echo "$*" >> "$PODMAN_LOG"
case "$1" in
  info) [ -z "$FAKE_DOWN" ] || exit 1; exit 0 ;;
  version) echo "\${FAKE_VERSION:-5.7.1}"; exit 0 ;;
esac
case "$1 $2" in
  "pod exists") [ -f "$S/pod-$3" ] ;;
  "pod create")
    name=""; label=""
    while [ $# -gt 0 ]; do case "$1" in --name) name="$2"; shift 2 ;; --label) label="$2"; shift 2 ;; *) shift ;; esac; done
    echo "$label" > "$S/pod-$name" ;;
  "pod inspect") [ -f "$S/pod-$3" ] && cat "$S/pod-$3" || exit 1 ;;
  "pod rm") for a in "$@"; do case "$a" in pod|rm|-f) ;; *) rm -f "$S/pod-$a"; rm -f "$S"/ctr-* ;; esac; done ;;
  "volume exists") [ -f "$S/vol-$3" ] ;;
  "volume create")
    name=""; for a in "$@"; do case "$a" in volume|create|--label) ;; *=*) ;; *) name="$a" ;; esac; done
    echo "$name" > "$S/vol-$name"; echo "$name" ;;
  "volume inspect") [ -f "$S/vol-$3" ] && echo "tonoman.dev/managed-by=tonomanctl-runtime" || exit 1 ;;
  "volume rm") for a in "$@"; do case "$a" in volume|rm|-f) ;; *) rm -f "$S/vol-$a" ;; esac; done ;;
  "secret create") mkdir -p "$S/secrets"; cat > "$S/secrets/$3" ;;
  "secret rm") for a in "$@"; do case "$a" in secret|rm|-f) ;; *) rm -f "$S/secrets/$a" ;; esac; done ;;
  "secret exists") [ -f "$S/secrets/$3" ] ;;
  "image exists") [ -n "$FAKE_IMAGE_PRESENT" ] ;;
  "image pull") ;;
  "exec "*) ;;
  "logs "*) last=""; for a in "$@"; do last="$a"; done; cat "$S/log-$last" 2>/dev/null; exit 0 ;;
esac
rc=$?
case "$1" in pod|volume|secret|image|exec|logs) exit $rc ;; esac
case "$1" in
  pull) exit 0 ;;
  run)
    name=""; for a in "$@"; do case "$prev" in --name) name="$a" ;; esac; prev="$a"; done
    touch "$S/ctr-$name"
    if [ "$name" = "tonoman-runtime-api" ]; then
      { echo "migrations run: 0001_initial"; [ -z "$FAKE_ENROL_FAIL" ] || echo "cloud enrol: Error: the enrolment is not open (used or expired)"; [ -n "$FAKE_NO_LISTENING" ] || echo "runtime-api listening on 8080"; } > "$S/log-$name"
    fi
    echo "$name"; exit 0 ;;
  ps) echo -e "tonoman-runtime-db\\tUp 1 second"; exit 0 ;;
esac
exit 0
`;

defineTonomanctlSuite({
  name: "tonomanctl (v2 runtime, bash)",
  available: existsSync(bash) || process.platform !== "win32",
  fakeFile: "podman",
  fakeText: FAKE_PODMAN,
  checksFileMode: process.platform !== "win32",
  toShellPath: (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p),
  run: (args, env) =>
    new Promise((resolve) => {
      const child = spawn(bash, [SCRIPT, ...args], { env: { ...process.env, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill(), 60_000);
      child.on("close", (status) => (clearTimeout(timer), resolve({ status, stdout, stderr })));
    }),
});
