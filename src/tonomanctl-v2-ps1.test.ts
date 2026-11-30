// tonomanctl for the v2 runtime, PowerShell flavour (docs/v2/tonomanctl.md). The tests are in tonomanctl-v2.suite.ts, written once for both flavours.
// A fake podman (itself a PowerShell script) records what it is asked to do and keeps a little state. Needs PowerShell 7 (`pwsh`).
import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import { defineTonomanctlSuite } from "./tonomanctl-v2.suite";

const SCRIPT = path.resolve(__dirname, "../build/tonomanctl/tonomanctl-v2.ps1");
const haveLauncher = !spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { windowsHide: true }).error;

/** The same fake podman as the bash flavour has, written for PowerShell. `secret create NAME FILE` reads the file (`-` reads standard input). */
const FAKE_PODMAN = `
$S = $env:PODMAN_STATE
Add-Content -Path $env:PODMAN_LOG -Value ($args -join " ")
$a = @($args)
$c1 = $a[0]
$c2 = if ($a.Count -gt 1) { $a[1] } else { "" }
$c3 = if ($a.Count -gt 2) { $a[2] } else { "" }
function Has($p) { Test-Path (Join-Path $S $p) }
function Rm-Files($pattern) { Get-ChildItem -Path $S -Filter $pattern -ErrorAction SilentlyContinue | Remove-Item -Force }
if ($c1 -eq "info") { if ($env:FAKE_DOWN) { exit 1 } else { exit 0 } }
if ($c1 -eq "version") { if ($env:FAKE_VERSION) { Write-Output $env:FAKE_VERSION } else { Write-Output "5.7.1" }; exit 0 }
switch ("$c1 $c2") {
  "pod exists" { if (Has "pod-$c3") { exit 0 } else { exit 1 } }
  "pod create" {
    $name = ""; $label = ""
    for ($i = 0; $i -lt $a.Count; $i++) { if ($a[$i] -eq "--name") { $name = $a[$i + 1] } elseif ($a[$i] -eq "--label") { $label = $a[$i + 1] } }
    Set-Content -Path (Join-Path $S "pod-$name") -Value $label
    exit 0
  }
  "pod inspect" { if (Has "pod-$c3") { Get-Content (Join-Path $S "pod-$c3"); exit 0 } else { exit 1 } }
  "pod rm" {
    foreach ($x in $a[2..($a.Count - 1)]) { if ($x -ne "-f") { Remove-Item -Force (Join-Path $S "pod-$x") -ErrorAction SilentlyContinue; Rm-Files "ctr-*" } }
    exit 0
  }
  "volume exists" { if (Has "vol-$c3") { exit 0 } else { exit 1 } }
  "volume create" {
    $name = ""; $skip = $false
    foreach ($x in $a[2..($a.Count - 1)]) { if ($skip) { $skip = $false } elseif ($x -eq "--label") { $skip = $true } else { $name = $x } }
    Set-Content -Path (Join-Path $S "vol-$name") -Value $name
    Write-Output $name
    exit 0
  }
  "volume inspect" { if (Has "vol-$c3") { Write-Output "tonoman.dev/managed-by=tonomanctl-runtime"; exit 0 } else { exit 1 } }
  "volume rm" { foreach ($x in $a[2..($a.Count - 1)]) { if ($x -ne "-f") { Remove-Item -Force (Join-Path $S "vol-$x") -ErrorAction SilentlyContinue } }; exit 0 }
  "secret create" {
    New-Item -ItemType Directory -Force (Join-Path $S "secrets") | Out-Null
    $dest = Join-Path (Join-Path $S "secrets") $c3
    if ($a[3] -eq "-") { [IO.File]::WriteAllText($dest, [Console]::In.ReadToEnd()) } else { Copy-Item -Force $a[3] $dest }
    exit 0
  }
  "secret rm" { foreach ($x in $a[2..($a.Count - 1)]) { if ($x -ne "-f") { Remove-Item -Force (Join-Path (Join-Path $S "secrets") $x) -ErrorAction SilentlyContinue } }; exit 0 }
  "secret exists" { if (Test-Path (Join-Path (Join-Path $S "secrets") $c3)) { exit 0 } else { exit 1 } }
  "image exists" { if ($env:FAKE_IMAGE_PRESENT) { exit 0 } else { exit 1 } }
  "image pull" { exit 0 }
  "exec $c2" { exit 0 }
  "logs $c2" {
    $last = $a[$a.Count - 1]
    $f = Join-Path $S "log-$last"
    if (Test-Path $f) { Get-Content $f }
    exit 0
  }
}
if ($c1 -eq "pull") { exit 0 }
if ($c1 -eq "run") {
  $name = ""
  for ($i = 0; $i -lt $a.Count; $i++) { if ($a[$i] -eq "--name") { $name = $a[$i + 1] } }
  New-Item -ItemType File -Force (Join-Path $S "ctr-$name") | Out-Null
  if ($name -eq "tonoman-runtime-api") {
    $lines = @("migrations run: 0001_initial")
    if ($env:FAKE_ENROL_FAIL) { $lines += "cloud enrol: Error: the enrolment is not open (used or expired)" }
    if (-not $env:FAKE_NO_LISTENING) { $lines += "runtime-api listening on 8080" }
    Set-Content -Path (Join-Path $S "log-$name") -Value $lines
  }
  Write-Output $name
  exit 0
}
if ($c1 -eq "ps") { Write-Output ("tonoman-runtime-db" + [char]9 + "Up 1 second"); exit 0 }
exit 0
`;

/** The suite writes the arguments of the bash script (--cloud URL, --release TAG, --no-up, --purge-data). The PowerShell script has these as parameters. */
const toPowerShell = (args: string[]): string[] => {
  const names: Record<string, string> = { "--cloud": "-Cloud", "--release": "-Release", "--no-up": "-NoUp", "--purge-data": "-PurgeData" };
  return args.map((x) => names[x] ?? x);
};

defineTonomanctlSuite({
  name: "tonomanctl (v2 runtime, PowerShell)",
  available: haveLauncher,
  fakeFile: "podman.ps1",
  fakeText: FAKE_PODMAN,
  checksFileMode: process.platform !== "win32",
  toShellPath: (p) => p,
  run: (args, env) =>
    new Promise((resolve) => {
      const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-File", SCRIPT, ...toPowerShell(args)], { env: { ...process.env, ...env }, windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill(), 90_000);
      child.on("close", (status) => (clearTimeout(timer), resolve({ status, stdout, stderr })));
    }),
});

// Windows PowerShell 5.1 is the one that comes with Windows, and a person may run the script with it. It must stop with a plain message, not a stack trace.
const haveWindowsPowerShell = process.platform === "win32" && !spawnSync("powershell.exe", ["-NoProfile", "-Command", "exit 0"], { windowsHide: true }).error;
describe.skipIf(!haveWindowsPowerShell)("an old PowerShell", () => {
  it("Windows PowerShell 5.1 stops at once and says to install PowerShell 7 and how, with no stack trace and nothing run", () => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "status"], { windowsHide: true, encoding: "utf8", env: { ...process.env, PODMAN: "podman-that-is-not-here" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("PowerShell 7");
    expect(r.stderr).toContain("winget install Microsoft.PowerShell");
    expect(r.stderr).not.toMatch(/at <ScriptBlock>|CategoryInfo|FullyQualifiedErrorId/);
    expect(r.stderr).not.toContain("podman is not installed"); // it stopped before it did anything
  });
});
