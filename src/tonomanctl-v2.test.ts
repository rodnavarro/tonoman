// tonomanctl for the v2 runtime (docs/v2/tonomanctl.md): a fake podman on the PATH records what it is asked to do and keeps a little state
// (pods, volumes, secrets, what a secret holds). The whole effect of the script on the machine is checked. Needs bash (Git Bash on Windows).
import { describe, it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // a script that starts bash many times is slow on Windows
const SCRIPT = path.resolve(__dirname, "../build/tonomanctl/tonomanctl-v2.sh");
// Git's usr/bin/bash, not bin/bash: the latter is a launcher that re-attaches a console and can hang under a test runner.
const bash = process.platform === "win32" ? "C:/Program Files/Git/usr/bin/bash.exe" : "bash";
const haveBash = existsSync(bash) || process.platform !== "win32";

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

const sh = (args: string[], env: Record<string, string>) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(bash, [SCRIPT, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (status) => (clearTimeout(timer), resolve({ status, stdout, stderr })));
  });

const toPosix = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);

/** A machine with a fake podman (or none). */
function machine(o: { podman?: boolean } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "tonomanctl2-"));
  const bin = path.join(home, "bin");
  const state = path.join(home, "podman-state");
  mkdirSync(bin);
  mkdirSync(state);
  if (o.podman !== false) writeFileSync(path.join(bin, "podman"), FAKE_PODMAN, { mode: 0o755 });
  const H = toPosix(home);
  const run = (args: string[], env: Record<string, string> = {}) =>
    sh(args, {
      HOME: H,
      TONOMAN_HOME: `${H}/.tonoman`,
      PODMAN: o.podman === false ? "podman-that-is-not-here" : toPosix(path.join(bin, "podman")),
      PODMAN_LOG: `${H}/podman.log`,
      PODMAN_STATE: toPosix(state),
      TONOMAN_WAIT_SECONDS: "5",
      ...env,
    });
  const log = () => (existsSync(path.join(home, "podman.log")) ? readFileSync(path.join(home, "podman.log"), "utf8") : "");
  const dir = path.join(home, ".tonoman", "runtime");
  const secretsEnv = () => readFileSync(path.join(dir, "secrets.env"), "utf8");
  const value = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(secretsEnv())![1];
  const stored = (name: string) => readFileSync(path.join(state, "secrets", name), "utf8");
  return { home: H, state, dir, run, log, secretsEnv, value, stored, drop: () => rmSync(home, { recursive: true, force: true }) };
}
const TOKEN = "tpe_ONE-TIME-token-0123456789";

describe.skipIf(!haveBash)("tonomanctl (v2 runtime)", () => {
  describe("install", () => {
    it("one command: writes the settings, makes one pod with a database, runtime-api and a worker, and enrols with the one-time token", async () => {
      const m = machine();
      try {
        const r = await m.run(["install", TOKEN, "--cloud", "https://cloud.example.test", "--release", "v2.0.1"]);
        expect(r.status, r.stderr + r.stdout).toBe(0);
        const log = m.log();
        expect(log).toContain("pull -q ghcr.io/rodnavarro/tonoman:v2.0.1");
        expect(log).toMatch(/pod create --name tonoman-runtime .*--label tonoman\.dev\/managed-by=tonomanctl-runtime/);
        const order = ["--name tonoman-runtime-db", "--name tonoman-runtime-api", "--name tonoman-runtime-worker"].map((n) => log.indexOf(n));
        expect(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2]).toBe(true);
        expect(log).toMatch(/run -d --pod tonoman-runtime --name tonoman-runtime-api .*node \/opt\/tonoman\/dist\/cli\.js api/);
        expect(log).toMatch(/run -d --pod tonoman-runtime --name tonoman-runtime-worker .*node \/opt\/tonoman\/dist\/cli\.js worker --v2/);
        expect(log).toContain("TONOMAN_INFERENCE=subscription");
        expect(log).toContain("TONOMAN_CLOUD_URL=https://cloud.example.test");
        expect(log).toContain("exec tonoman-runtime-db pg_isready"); // the API starts when the database answers
        for (const v of ["tonoman-runtime-pgdata", "tonoman-runtime-claude", "tonoman-runtime-state"]) expect(log).toContain(v);
        expect(r.stdout).toMatch(/online|Up/i);
      } finally {
        m.drop();
      }
    });

    it("the runtime config names the variables, it holds no secret; the one-time token goes in a podman secret read as TONOMAN_CLOUD_ENROL_TOKEN", async () => {
      const m = machine();
      try {
        expect((await m.run(["install", TOKEN])).status).toBe(0);
        const cfg = JSON.parse(readFileSync(path.join(m.dir, "runtime.json"), "utf8"));
        expect(cfg.pools).toEqual([{ name: "default", slots: 2, appTokenEnv: "TONOMAN_POOL_DEFAULT_APP_TOKEN", workerTokenEnv: "TONOMAN_POOL_DEFAULT_WORKER_TOKEN", cloudEnrolEnv: "TONOMAN_CLOUD_ENROL_TOKEN" }]);
        expect(cfg.agents).toEqual([]);
        expect(JSON.stringify(cfg)).not.toContain(TOKEN);
        expect(m.stored("tonoman-runtime-enrol")).toBe(TOKEN);
        expect(m.log()).toMatch(/--secret tonoman-runtime-enrol,type=env,target=TONOMAN_CLOUD_ENROL_TOKEN/);
      } finally {
        m.drop();
      }
    });

    it("no secret is on a command line, in the output of the installer or in an env file for a container: the token, the seal key, the passwords", async () => {
      const m = machine();
      try {
        const r = await m.run(["install", TOKEN]);
        expect(r.status).toBe(0);
        const secrets = [TOKEN, m.value("TONOMAN_SEAL_KEY"), m.value("POSTGRES_PASSWORD"), m.value("TONOMAN_POOL_DEFAULT_WORKER_TOKEN"), m.value("TONOMAN_POOL_DEFAULT_APP_TOKEN")];
        for (const s of secrets) {
          expect(s.length).toBeGreaterThanOrEqual(24);
          expect(m.log(), "podman command lines").not.toContain(s);
          expect(r.stdout + r.stderr, "the installer's own output").not.toContain(s);
        }
        expect(m.log()).not.toMatch(/--env-file/); // a container gets plain settings with -e and secrets with --secret only
        // The values are in podman secrets, which `podman inspect` does not print: the secrets are by name.
        expect(m.stored("tonoman-runtime-seal-key")).toBe(m.value("TONOMAN_SEAL_KEY"));
        expect(m.stored("tonoman-runtime-database-url")).toContain(m.value("POSTGRES_PASSWORD"));
        expect(m.stored("tonoman-runtime-worker-token")).toBe(m.value("TONOMAN_POOL_DEFAULT_WORKER_TOKEN"));
        expect(m.log()).toMatch(/--secret tonoman-runtime-seal-key,type=env,target=TONOMAN_SEAL_KEY/);
        expect(m.log()).toMatch(/--secret tonoman-runtime-db-password,type=env,target=POSTGRES_PASSWORD/);
        // Nothing in the settings file that a container reads has a secret.
        expect(readFileSync(path.join(m.dir, "settings.env"), "utf8")).not.toMatch(secrets.join("|").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      } finally {
        m.drop();
      }
    });

    it("the file that holds the secrets is readable by the user alone", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN]);
        if (process.platform !== "win32") {
          expect(statSync(path.join(m.dir, "secrets.env")).mode & 0o077).toBe(0);
          expect(statSync(m.dir).mode & 0o077).toBe(0);
        }
        expect(m.secretsEnv()).toMatch(/^TONOMAN_SEAL_KEY=.{32,}$/m);
      } finally {
        m.drop();
      }
    });
  });

  describe("checks first: a machine that cannot run it is left as it is", () => {
    it("without podman it says what to do and writes nothing", async () => {
      const m = machine({ podman: false });
      try {
        const r = await m.run(["install", TOKEN]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/podman is not installed/);
        expect(existsSync(path.join(m.home, ".tonoman"))).toBe(false);
      } finally {
        m.drop();
      }
    });
    it("with podman that is not running it says how to start it, and writes nothing", async () => {
      const m = machine();
      try {
        const r = await m.run(["install", TOKEN], { FAKE_DOWN: "1" });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/podman machine start/);
        expect(existsSync(path.join(m.home, ".tonoman"))).toBe(false);
        expect(m.log()).not.toMatch(/pull|pod create|run |secret create/);
      } finally {
        m.drop();
      }
    });
    it("with a podman that is too old (no secrets of type env) it says which version is needed, and writes nothing", async () => {
      const m = machine();
      try {
        const r = await m.run(["install", TOKEN], { FAKE_VERSION: "3.4.4" });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/podman 4\.4 or newer/);
        expect(existsSync(path.join(m.home, ".tonoman"))).toBe(false);
      } finally {
        m.drop();
      }
    });
    it("a pod or a volume that has our name and is not ours stops the install, and nothing is removed", async () => {
      const m = machine();
      try {
        writeFileSync(path.join(m.state, "pod-tonoman-runtime"), "something=else\n");
        const r = await m.run(["install", TOKEN]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/tonoman-runtime/);
        expect(r.stderr).toMatch(/not made by tonomanctl|already exists/);
        expect(m.log()).not.toMatch(/pod rm|volume rm|pod create|secret create/);
        expect(existsSync(path.join(m.home, ".tonoman"))).toBe(false);
      } finally {
        m.drop();
      }
    });
    it("a missing token says how to get one", async () => {
      const m = machine();
      try {
        const r = await m.run(["install"]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/Hub/);
      } finally {
        m.drop();
      }
    });
  });

  describe("it never touches what is already on the machine", () => {
    it("a v1 pod `tonoman`, its volumes and another stack are not removed by install, down, update or uninstall", async () => {
      const m = machine();
      try {
        for (const f of ["pod-tonoman", "pod-tonoman-signup-web", "vol-tonoman-claude", "vol-tonoman-state", "vol-tonoman-homes"]) writeFileSync(path.join(m.state, f), "x\n");
        expect((await m.run(["install", TOKEN, "--release", "v2.0.1"])).status).toBe(0);
        expect((await m.run(["down"])).status).toBe(0);
        expect((await m.run(["up"])).status).toBe(0);
        expect((await m.run(["update", "v2.0.2"])).status).toBe(0);
        expect((await m.run(["uninstall", "--purge-data"])).status).toBe(0);
        const rm = m.log().split("\n").filter((l) => /^(pod rm|volume rm|rm|secret rm|stop|kill)/.test(l)).join("\n");
        for (const v1 of ["tonoman-claude", "tonoman-state", "tonoman-homes", "tonoman-signup-web"]) expect(rm).not.toMatch(new RegExp(`(^| )${v1}( |$)`, "m"));
        expect(rm).not.toMatch(/(^| )tonoman( |$)/m);
        for (const f of ["pod-tonoman", "pod-tonoman-signup-web", "vol-tonoman-claude", "vol-tonoman-state", "vol-tonoman-homes"]) expect(existsSync(path.join(m.state, f)), f).toBe(true);
      } finally {
        m.drop();
      }
    });
  });

  describe("an install that cannot enrol", () => {
    it("says so with the way out: the token was used or has expired", async () => {
      const m = machine();
      try {
        const r = await m.run(["install", TOKEN], { FAKE_ENROL_FAIL: "1" });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/Mint a new command in the Hub/);
        expect(r.stderr).toMatch(/tonomanctl uninstall/);
        expect(r.stderr + r.stdout).not.toContain(TOKEN);
      } finally {
        m.drop();
      }
    });
    it("a second install on the same machine is refused, with the verbs to use", async () => {
      const m = machine();
      try {
        expect((await m.run(["install", TOKEN])).status).toBe(0);
        const r = await m.run(["install", "tpe_another-token-00000000000"]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/already installed/);
        expect(r.stderr).toMatch(/uninstall/);
      } finally {
        m.drop();
      }
    });
  });

  describe("up, down, status, logs, login, update, uninstall", () => {
    it("down stops the pod and keeps the data; up brings it back from the saved secrets, without pulling an image that is here", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN]);
        const seal = m.value("TONOMAN_SEAL_KEY");
        expect((await m.run(["down"])).status).toBe(0);
        expect(existsSync(path.join(m.state, "pod-tonoman-runtime"))).toBe(false);
        expect(existsSync(path.join(m.state, "vol-tonoman-runtime-pgdata"))).toBe(true);
        rmSync(path.join(m.state, "secrets"), { recursive: true, force: true }); // as after a podman reset
        expect((await m.run(["up"], { FAKE_IMAGE_PRESENT: "1" })).status).toBe(0);
        expect(m.stored("tonoman-runtime-seal-key")).toBe(seal); // the same key: the sealed credential in the database still opens
        expect(m.log().match(/pull -q/g)?.length).toBe(1); // the install pulled; up did not
        expect(m.value("TONOMAN_SEAL_KEY")).toBe(seal);
      } finally {
        m.drop();
      }
    });
    it("the verbs say so when there is nothing installed", async () => {
      const m = machine();
      try {
        for (const v of ["up", "status", "logs", "login", "update"]) {
          const r = await m.run([v, "v2.0.2"]);
          expect(r.status, v).not.toBe(0);
          expect(r.stderr + r.stdout, v).toMatch(/not installed|install/i);
        }
      } finally {
        m.drop();
      }
    });
    it("status shows the containers and says whether runtime-api is online", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN]);
        const r = await m.run(["status"]);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/tonoman-runtime/);
        expect(r.stdout).toMatch(/runtime-api listening/);
      } finally {
        m.drop();
      }
    });
    it("logs follow runtime-api, the worker or the database", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN]);
        for (const [what, name] of [["api", "tonoman-runtime-api"], ["worker", "tonoman-runtime-worker"], ["db", "tonoman-runtime-db"]]) {
          await m.run(["logs", what]);
          expect(m.log()).toMatch(new RegExp(`logs -f --tail 100 ${name}`));
        }
        expect((await m.run(["logs", "nonsense"])).status).not.toBe(0);
      } finally {
        m.drop();
      }
    });
    it("login opens the login of Claude in the worker, where the logins stay", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN]);
        await m.run(["login"]);
        expect(m.log()).toMatch(/exec -it tonoman-runtime-worker claude login/);
      } finally {
        m.drop();
      }
    });
    it("update needs a release, pulls it, keeps every volume, and brings the pod up on it", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN, "--release", "v2.0.1"]);
        expect((await m.run(["update"])).status).not.toBe(0); // no release named: nothing happens
        expect((await m.run(["update", "v2.0.2"])).status).toBe(0);
        expect(m.log()).toContain("pull -q ghcr.io/rodnavarro/tonoman:v2.0.2");
        expect(m.log()).not.toMatch(/volume rm/);
        expect(readFileSync(path.join(m.dir, "settings.env"), "utf8")).toContain("TONOMAN_RELEASE=v2.0.2");
      } finally {
        m.drop();
      }
    });
    it("uninstall removes the pod, the podman secrets and the settings, and keeps the data and the saved secrets (they open that data) until --purge-data is given", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN]);
        const seal = m.value("TONOMAN_SEAL_KEY");
        const pass = m.value("POSTGRES_PASSWORD");
        expect((await m.run(["uninstall"])).status).toBe(0);
        expect(existsSync(path.join(m.state, "pod-tonoman-runtime"))).toBe(false);
        expect(readdirSync(path.join(m.state, "secrets")).length).toBe(0);
        expect(existsSync(path.join(m.dir, "settings.env"))).toBe(false);
        expect(existsSync(path.join(m.dir, "runtime.json"))).toBe(false);
        expect(m.log()).not.toMatch(/volume rm/);
        for (const v of ["pgdata", "claude", "state"]) expect(existsSync(path.join(m.state, `vol-tonoman-runtime-${v}`))).toBe(true);
        // An install again finds the data and opens it with the same keys.
        expect((await m.run(["install", "tpe_another-token-00000000000"])).status).toBe(0);
        expect(m.value("TONOMAN_SEAL_KEY")).toBe(seal);
        expect(m.value("POSTGRES_PASSWORD")).toBe(pass);
        const r = await m.run(["uninstall", "--purge-data"]);
        expect(r.status).toBe(0);
        expect(existsSync(path.join(m.dir, "secrets.env"))).toBe(false);
        for (const v of ["pgdata", "claude", "state"]) expect(existsSync(path.join(m.state, `vol-tonoman-runtime-${v}`))).toBe(false);
      } finally {
        m.drop();
      }
    });
  });

  describe("a value from outside is never run as shell code", () => {
    // The install command comes from the Hub and a person pastes it. The script runs with a PWNED file path inside each bad value.
    const nothingDone = (m: ReturnType<typeof machine>) => {
      expect(existsSync(path.join(m.home, "PWNED"))).toBe(false);
      expect(existsSync(path.join(m.home, ".tonoman"))).toBe(false); // no file was made
      expect(m.log()).not.toMatch(/pull|pod create|run |secret create/);
    };
    it("a bad release stops the install: nothing is written, nothing runs", async () => {
      for (const bad of ["x;touch HOME/PWNED", "$(touch HOME/PWNED)", "`touch HOME/PWNED`", "a b", "a" + String.fromCharCode(10) + "b", "x'y", 'x"y', "-rf", "a|b", "a&b", "a>b", "a$IFS"]) {
        const m = machine();
        try {
          const r = await m.run(["install", TOKEN, "--release", bad.replace("HOME", m.home), "--no-up"]);
          expect(r.status, JSON.stringify(bad)).not.toBe(0);
          expect(r.stderr, JSON.stringify(bad)).toMatch(/not a release tag|unknown option/); // a newline splits the argument on Windows
          nothingDone(m);
        } finally {
          m.drop();
        }
      }
    });
    it("a bad Cloud address stops the install the same way", async () => {
      for (const bad of ["https://x/$(touch HOME/PWNED)", "https://x;touch HOME/PWNED", "https://x/`touch HOME/PWNED`", "ftp://x", "javascript:1", "https://", "http://evil.example", "https://x y", "https://x/\"y", "https://x'y", "file:///etc/passwd", "x"]) {
        const m = machine();
        try {
          const r = await m.run(["install", TOKEN, "--cloud", bad.replace("HOME", m.home), "--no-up"]);
          expect(r.status, JSON.stringify(bad)).not.toBe(0);
          expect(r.stderr, JSON.stringify(bad)).toMatch(/not a Cloud address/);
          nothingDone(m);
        } finally {
          m.drop();
        }
      }
    });
    it("a good release and a good Cloud address (also a local one for a stack on this machine) are accepted", async () => {
      for (const [rel, cloud] of [["v2.0.1", "https://cloud.example.test"], ["pr-61", "https://cloud.example.test:8443/api"], ["latest", "http://localhost:18080"], ["1.2.3-rc.1", "http://127.0.0.1:18080"]]) {
        const m = machine();
        try {
          const r = await m.run(["install", TOKEN, "--release", rel, "--cloud", cloud, "--no-up"]);
          expect(r.status, rel + " " + cloud + r.stderr).toBe(0);
          expect(readFileSync(path.join(m.dir, "settings.env"), "utf8")).toBe(`TONOMAN_RELEASE=${rel}${String.fromCharCode(10)}TONOMAN_CLOUD_URL=${cloud}${String.fromCharCode(10)}`);
        } finally {
          m.drop();
        }
      }
    });
    it("the same values from the environment, and the image names, are checked", async () => {
      const bads: [string, string][] = [
        ["TONOMAN_RELEASE", "x;touch HOME/PWNED"],
        ["TONOMAN_CLOUD_URL", "https://x/$(touch HOME/PWNED)"],
        ["TONOMAN_IMAGE_REPO", "ghcr.io/x;touch HOME/PWNED"],
        ["TONOMAN_IMAGE_REPO", "$(touch HOME/PWNED)"],
        ["TONOMAN_PG_IMAGE", "postgres:16 --privileged"],
        ["TONOMAN_PG_IMAGE", "`touch HOME/PWNED`"],
      ];
      for (const [name, bad] of bads) {
        const m = machine();
        try {
          const r = await m.run(["install", TOKEN, "--no-up"], { [name]: bad.replace("HOME", m.home) });
          expect(r.status, name + " " + bad).not.toBe(0);
          nothingDone(m);
        } finally {
          m.drop();
        }
      }
    });
    it("a settings file that was edited by hand is read, never run: up refuses a bad value and nothing runs", async () => {
      const m = machine();
      try {
        expect((await m.run(["install", TOKEN, "--no-up"])).status).toBe(0);
        for (const line of ["TONOMAN_RELEASE=x;touch HOME/PWNED", "TONOMAN_RELEASE=$(touch HOME/PWNED)", "TONOMAN_CLOUD_URL=https://x/$(touch HOME/PWNED)", "TONOMAN_CLOUD_URL=http://evil.example"]) {
          const [k] = line.split("=");
          const file = path.join(m.dir, "settings.env");
          const good = k === "TONOMAN_RELEASE" ? "TONOMAN_CLOUD_URL=https://cloud.example.test" + String.fromCharCode(10) : "TONOMAN_RELEASE=v2.0.1" + String.fromCharCode(10);
          writeFileSync(file, line.replace("HOME", m.home) + String.fromCharCode(10) + good);
          const r = await m.run(["up"]);
          expect(r.status, line).not.toBe(0);
          expect(r.stderr, line).toMatch(/not a release tag|Cloud address/);
          expect(existsSync(path.join(m.home, "PWNED")), line).toBe(false);
          expect(m.log(), line).not.toMatch(/pull|pod create|run |secret create/);
        }
      } finally {
        m.drop();
      }
    });
    it("a bad release for update stops it, and the settings stay as they were", async () => {
      const m = machine();
      try {
        await m.run(["install", TOKEN, "--release", "v2.0.1", "--no-up"]);
        const before = readFileSync(path.join(m.dir, "settings.env"), "utf8");
        const r = await m.run(["update", `x;touch ${m.home}/PWNED`]);
        expect(r.status).not.toBe(0);
        expect(readFileSync(path.join(m.dir, "settings.env"), "utf8")).toBe(before);
        expect(existsSync(path.join(m.home, "PWNED"))).toBe(false);
      } finally {
        m.drop();
      }
    });
  });

  describe("an enrolment that fails is said at once", () => {
    it("the install does not wait for the whole time limit, and says the enrolment did not finish", async () => {
      const m = machine();
      try {
        const started = Date.now();
        const r = await m.run(["install", TOKEN], { FAKE_ENROL_FAIL: "1", FAKE_NO_LISTENING: "1", TONOMAN_WAIT_SECONDS: "60" });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/enrolment did not finish/);
        expect(Date.now() - started).toBeLessThan(30_000);
      } finally {
        m.drop();
      }
    });
  });
});
