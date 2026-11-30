# tonomanctl for the Tonoman v2 runtime: run a runtime on your own computer and enrol it in Tonoman Cloud. PowerShell flavour.
#
#   tonomanctl install <token> [-Cloud URL] [-Release TAG] [-NoUp]
#   tonomanctl up | down | status | logs [api|worker|db] | login | update <TAG> | uninstall [-PurgeData]
#
# The same pod, containers, names, secrets and checks as tonomanctl-v2.sh, with Podman on Windows (podman machine). Read
# docs/v2/tonomanctl.md. Checks first, and changes nothing on a machine that cannot run the runtime. Never updates on its own.
# It never touches a pod, container, volume or secret that it did not make (v1's pod `tonoman`, another stack). Secrets are in
# ~\.tonoman\runtime\secrets.env, readable by you alone. Podman keeps them as podman secrets, which a container reads as environment
# variables: they are on no command line and not in `podman inspect`.
[CmdletBinding()]
param(
  [Parameter(Position = 0)] [string] $Command = "",
  [Parameter(Position = 1)] [string] $Arg = "",
  [string] $Cloud = $(if ($env:TONOMAN_CLOUD_URL) { $env:TONOMAN_CLOUD_URL } else { "https://api.tonoman.com" }),
  [string] $Release = $(if ($env:TONOMAN_RELEASE) { $env:TONOMAN_RELEASE } else { "latest" }),
  [switch] $NoUp,
  [switch] $PurgeData
)
# Windows PowerShell 5.1 comes with Windows and a person may run this file with it. It stops here with a plain message. (A "#Requires -Version 7.0" line would stop it too,
# but with PowerShell's own text, which does not say how to get version 7.)
if ($PSVersionTable.PSVersion.Major -lt 7) {
  [Console]::Error.WriteLine("tonomanctl: this needs PowerShell 7 or newer (this is PowerShell $($PSVersionTable.PSVersion)). Install it with: winget install Microsoft.PowerShell - then run this again with 'pwsh', not 'powershell'.")
  exit 1
}
$ErrorActionPreference = "Stop"
$TonomanHome = if ($env:TONOMAN_HOME) { $env:TONOMAN_HOME } else { Join-Path $HOME ".tonoman" }
$Dir = Join-Path $TonomanHome "runtime"
$SecretsEnv = Join-Path $Dir "secrets.env"
$SettingsEnv = Join-Path $Dir "settings.env"
$ConfigJson = Join-Path $Dir "runtime.json"
$Podman = if ($env:PODMAN) { $env:PODMAN } else { "podman" }
$Pod = "tonoman-runtime"
$Label = "tonoman.dev/managed-by=tonomanctl-runtime"
$ImageRepo = if ($env:TONOMAN_IMAGE_REPO) { $env:TONOMAN_IMAGE_REPO } else { "ghcr.io/rodnavarro/tonoman" }
$PgImage = if ($env:TONOMAN_PG_IMAGE) { $env:TONOMAN_PG_IMAGE } else { "docker.io/library/postgres:16" }
$Wait = if ($env:TONOMAN_WAIT_SECONDS) { [int]$env:TONOMAN_WAIT_SECONDS } else { 90 }
$Volumes = @("tonoman-runtime-pgdata", "tonoman-runtime-claude", "tonoman-runtime-state")
$PSecrets = @("tonoman-runtime-db-password", "tonoman-runtime-database-url", "tonoman-runtime-seal-key", "tonoman-runtime-app-token", "tonoman-runtime-worker-token", "tonoman-runtime-enrol", "tonoman-runtime-config")

# The install command comes from the Hub and a person pastes it, and a few settings come from the environment. A value goes into a settings file and
# into podman's arguments, so each one is checked against a short list of safe characters before it is used. The script never runs a settings
# file (no dot-sourcing, no Invoke-Expression): a settings file is read key by key as text. `\z` is the end of the text: `$` would let a
# newline at the end pass.
function Valid-Release($v) { [bool]$v -and $v -cmatch '^[A-Za-z0-9._-]+\z' -and -not $v.StartsWith("-") }
function Valid-Cloud($v) { [bool]$v -and ($v -cmatch '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?\z' -or $v -cmatch '^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?\z') }
function Valid-Image($v) { [bool]$v -and $v -cmatch '^[A-Za-z0-9][A-Za-z0-9._/:-]*\z' -and -not $v.Contains("..") }
function Check-Values {
  if (-not (Valid-Image $ImageRepo)) { Fail "TONOMAN_IMAGE_REPO is not a valid image name. Nothing was changed." }
  if (-not (Valid-Image $PgImage)) { Fail "TONOMAN_PG_IMAGE is not a valid image name. Nothing was changed." }
}

function Fail($msg) { [Console]::Error.WriteLine("tonomanctl: $msg"); exit 1 }
function Say($msg) { Write-Host $msg }
# Runs podman. The output is returned as text, and $LASTEXITCODE is kept for the caller. Its errors never stop the script.
function Pm { $out = & $Podman @args 2>&1 | ForEach-Object { "$_" }; $script:Rc = $LASTEXITCODE; ($out -join "`n") }

function Check {
  if (-not (Get-Command $Podman -ErrorAction SilentlyContinue)) { Fail "podman is not installed. Get it from https://podman.io/docs/installation, then run this again." }
  Pm info | Out-Null
  if ($script:Rc -ne 0) { Fail "podman is installed but not running. On macOS or Windows: 'podman machine init' then 'podman machine start', then run this again." }
  $v = ((Pm version --format '{{.Client.Version}}') -split "`n")[0].Trim()
  if ($v -notmatch '^(\d+)\.(\d+)') { Fail "cannot read the podman version ('$v')." }
  $major = [int]$Matches[1]; $minor = [int]$Matches[2]
  if ($major -lt 4 -or ($major -eq 4 -and $minor -lt 4)) { Fail "podman 4.4 or newer is needed (podman secrets that a container reads as environment variables). Found $v." }
}
function Exists($kind, $name) { Pm $kind exists $name | Out-Null; $script:Rc -eq 0 }
function OursPod($name) { (Pm pod inspect $name --format '{{index .Labels "tonoman.dev/managed-by"}}') -match 'tonomanctl-runtime' }
function OursVolume($name) { (Pm volume inspect $name --format '{{index .Labels "tonoman.dev/managed-by"}}') -match 'tonomanctl-runtime' }

# A name that something else holds is not ours to use or to remove.
function Check-Names {
  if ((Exists pod $Pod) -and -not (OursPod $Pod)) { Fail "a pod named $Pod already exists and was not made by tonomanctl. Nothing was changed. Rename or remove it first." }
  foreach ($v in $Volumes) {
    if ((Exists volume $v) -and -not (OursVolume $v)) { Fail "a volume named $v already exists and was not made by tonomanctl. Nothing was changed. Rename or remove it first." }
  }
}
function Installed { Test-Path $SettingsEnv }
function Need-Installed { if (-not (Installed)) { Fail "not installed. Get the install command from the Hub." } }

function Random-Token {
  $chars = [char[]]"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
  -join (1..40 | ForEach-Object { $chars[[System.Security.Cryptography.RandomNumberGenerator]::GetInt32($chars.Length)] })
}
function Lock-Down($path) {
  # Readable by you alone. (On Linux and macOS PowerShell, chmod does it.)
  if ($IsWindows -or $PSVersionTable.PSEdition -eq "Desktop") {
    $who = if ($env:USERNAME) { $env:USERNAME } else { [Environment]::UserName }
    $perm = if (Test-Path -PathType Container $path) { "${who}:(OI)(CI)F" } else { "${who}:F" }
    icacls $path /inheritance:r /grant:r $perm *> $null
  } else { chmod 600 $path 2>$null }
}
function Read-KeyValues($file) {
  $h = @{}
  if (Test-Path $file) { Get-Content $file | Where-Object { $_ -and -not $_.StartsWith("#") } | ForEach-Object { $k, $v = $_ -split "=", 2; $h[$k] = $v.Trim() } }
  $h
}
# The keys in `$first` come first, the rest by name. Lines end with LF and there is no byte order mark, as in the bash flavour.
function Write-KeyValues($file, $h, $first = @()) {
  $keys = @($first | Where-Object { $h.ContainsKey($_) }) + @($h.Keys | Where-Object { $_ -notin $first } | Sort-Object)
  $text = (($keys | ForEach-Object { "$_=$($h[$_])" }) -join "`n") + "`n"
  [System.IO.File]::WriteAllText($file, $text, [System.Text.UTF8Encoding]::new($false))
  Lock-Down $file
}
$SettingsOrder = @("TONOMAN_RELEASE", "TONOMAN_CLOUD_URL")

function Install-Runtime {
  if (-not $Arg) { Fail "usage: tonomanctl install <token> [-Cloud URL] [-Release TAG] [-NoUp] - get the command, with its one-time token, from the Hub." }
  if ($Arg.StartsWith("-")) { Fail "the first argument must be the token from the Hub." }
  if ($Arg -cnotmatch '^[A-Za-z0-9._-]+\z') { Fail "that does not look like a token from the Hub. Copy the whole command again." }
  if ($Arg.Length -lt 16) { Fail "that token is too short. Copy the whole command from the Hub again." }
  if (-not (Valid-Release $Release)) { Fail "that is not a release tag (letters, digits, '.', '_' and '-' only). Nothing was changed." }
  if (-not (Valid-Cloud $Cloud)) { Fail "that is not a Cloud address (an https:// address with letters, digits, '.', '-', '_', ':' and '/' only). Nothing was changed." }
  Check-Values
  Check
  if (Installed) { Fail "already installed. 'tonomanctl status' shows it; 'tonomanctl uninstall' first to install again." }
  Check-Names
  New-Item -ItemType Directory -Force $Dir | Out-Null
  Lock-Down $Dir
  # The secrets of an earlier install are kept: they open the data that 'uninstall' leaves.
  $s = Read-KeyValues $SecretsEnv
  foreach ($k in "POSTGRES_PASSWORD", "TONOMAN_SEAL_KEY", "TONOMAN_POOL_DEFAULT_APP_TOKEN", "TONOMAN_POOL_DEFAULT_WORKER_TOKEN") { if (-not $s[$k]) { $s[$k] = Random-Token } }
  $s["TONOMAN_CLOUD_ENROL_TOKEN"] = $Arg
  Write-KeyValues $SecretsEnv $s
  Write-KeyValues $SettingsEnv @{ TONOMAN_RELEASE = $Release; TONOMAN_CLOUD_URL = $Cloud } $SettingsOrder
  # Names of variables only. The values are podman secrets.
  Set-Content -Path $ConfigJson -Encoding ascii -Value '{"pools":[{"name":"default","slots":2,"appTokenEnv":"TONOMAN_POOL_DEFAULT_APP_TOKEN","workerTokenEnv":"TONOMAN_POOL_DEFAULT_WORKER_TOKEN","cloudEnrolEnv":"TONOMAN_CLOUD_ENROL_TOKEN"}],"agents":[]}'
  Say "Saved. Your secrets are in $SecretsEnv (only you can read it)."
  if (-not $NoUp) { Up }
}

# A podman secret that is made from a file in the folder only you can read, so the value is on no command line. The file is removed at once.
function Mk-Secret($name, $value) {
  Pm secret rm -f $name | Out-Null
  $tmp = Join-Path $Dir ".secret-$([guid]::NewGuid().ToString('N'))"
  try {
    [System.IO.File]::WriteAllText($tmp, $value, [System.Text.UTF8Encoding]::new($false))
    Lock-Down $tmp
    Pm secret create $name $tmp | Out-Null
    if ($script:Rc -ne 0) { Fail "podman could not make the secret $name." }
  } finally { Remove-Item -Force $tmp -ErrorAction SilentlyContinue }
}

function Up {
  Check
  Need-Installed
  $set = Read-KeyValues $SettingsEnv
  $rel = if ($set.TONOMAN_RELEASE) { $set.TONOMAN_RELEASE } else { "latest" }
  $cloud = if ($set.TONOMAN_CLOUD_URL) { $set.TONOMAN_CLOUD_URL } else { "https://api.tonoman.com" }
  if (-not (Valid-Release $rel)) { Fail "the release in $SettingsEnv is not a release tag. Nothing was changed. 'tonomanctl update <release>' sets it." }
  if (-not (Valid-Cloud $cloud)) { Fail "the Cloud address in $SettingsEnv is not valid. Nothing was changed." }
  Check-Values
  $image = "${ImageRepo}:$rel"
  Check-Names
  if (Exists image $image) { Say "Using $image (already here)." } else { Say "Pulling $image ..."; Pm pull -q $image | Out-Null }
  if (Exists pod $Pod) { Say "Stopping the previous pod ..."; Pm pod rm -f $Pod | Out-Null }

  $s = Read-KeyValues $SecretsEnv
  foreach ($k in "POSTGRES_PASSWORD", "TONOMAN_SEAL_KEY", "TONOMAN_POOL_DEFAULT_APP_TOKEN", "TONOMAN_POOL_DEFAULT_WORKER_TOKEN") { if (-not $s[$k]) { Fail "$SecretsEnv is incomplete. 'tonomanctl uninstall -PurgeData', then install again." } }
  $enrol = $s["TONOMAN_CLOUD_ENROL_TOKEN"]
  Mk-Secret "tonoman-runtime-db-password" $s["POSTGRES_PASSWORD"]
  Mk-Secret "tonoman-runtime-database-url" "postgres://tonoman:$($s['POSTGRES_PASSWORD'])@127.0.0.1:5432/tonoman_runtime"
  Mk-Secret "tonoman-runtime-seal-key" $s["TONOMAN_SEAL_KEY"]
  Mk-Secret "tonoman-runtime-app-token" $s["TONOMAN_POOL_DEFAULT_APP_TOKEN"]
  Mk-Secret "tonoman-runtime-worker-token" $s["TONOMAN_POOL_DEFAULT_WORKER_TOKEN"]
  Mk-Secret "tonoman-runtime-config" ((Get-Content $ConfigJson -Raw).Trim())
  if ($enrol) { Mk-Secret "tonoman-runtime-enrol" $enrol } else { Pm secret rm -f tonoman-runtime-enrol | Out-Null }

  foreach ($v in $Volumes) { if (-not (Exists volume $v)) { Pm volume create --label $Label $v | Out-Null } }
  Pm pod create --name $Pod --label $Label | Out-Null

  Pm run -d --pod $Pod --name tonoman-runtime-db --restart=always --label $Label `
    -e POSTGRES_USER=tonoman -e POSTGRES_DB=tonoman_runtime `
    --secret "tonoman-runtime-db-password,type=env,target=POSTGRES_PASSWORD" `
    -v tonoman-runtime-pgdata:/var/lib/postgresql/data $PgImage | Out-Null
  $i = 0
  while ($true) {
    Pm exec tonoman-runtime-db pg_isready -U tonoman -d tonoman_runtime | Out-Null
    if ($script:Rc -eq 0) { break }
    $i++; if ($i -gt $Wait) { Fail "the database did not start in ${Wait}s. 'tonomanctl logs db' shows why." }
    Start-Sleep -Seconds 1
  }

  $apiArgs = @("run", "-d", "--pod", $Pod, "--name", "tonoman-runtime-api", "--restart=always", "--label", $Label,
    "-e", "PORT=8080", "-e", "TONOMAN_CONFIG=/etc/tonoman/runtime.json", "-e", "TONOMAN_CLOUD_URL=$cloud", "-e", "TONOMAN_VERSION=$rel",
    "--secret", "tonoman-runtime-database-url,type=env,target=DATABASE_URL",
    "--secret", "tonoman-runtime-seal-key,type=env,target=TONOMAN_SEAL_KEY",
    "--secret", "tonoman-runtime-app-token,type=env,target=TONOMAN_POOL_DEFAULT_APP_TOKEN",
    "--secret", "tonoman-runtime-worker-token,type=env,target=TONOMAN_POOL_DEFAULT_WORKER_TOKEN")
  if ($enrol) { $apiArgs += @("--secret", "tonoman-runtime-enrol,type=env,target=TONOMAN_CLOUD_ENROL_TOKEN") }
  $apiArgs += @("--secret", "tonoman-runtime-config,target=/etc/tonoman/runtime.json", $image, "node", "/opt/tonoman/dist/cli.js", "api")
  Pm @apiArgs | Out-Null

  # runtime-api says "listening" after its migrations and its enrolment; a failed enrolment is said before that.
  $i = 0
  $logs = Pm logs tonoman-runtime-api
  while (-not ($logs.Contains("runtime-api listening") -or $logs.Contains("cloud enrol:"))) {
    $i++; if ($i -gt $Wait) { Fail "runtime-api did not start in ${Wait}s. 'tonomanctl logs api' shows why." }
    Start-Sleep -Seconds 1
    $logs = Pm logs tonoman-runtime-api
  }
  if ($logs.Contains("cloud enrol:")) {
    $first = ($logs -split "`n" | Where-Object { $_.Contains("cloud enrol:") } | Select-Object -First 1)
    [Console]::Error.WriteLine("tonomanctl: Cloud did not accept the enrolment: $first")
    Fail "The enrolment did not finish: the token was used, it expired, or it never existed. Mint a new command in the Hub, run 'tonomanctl uninstall -PurgeData', then run the new command."
  }
  # The one-time token has done its work. It is not kept.
  $s.Remove("TONOMAN_CLOUD_ENROL_TOKEN")
  Write-KeyValues $SecretsEnv $s

  Pm run -d --pod $Pod --name tonoman-runtime-worker --restart=always --label $Label `
    -e TONOMAN_API_URL=http://127.0.0.1:8080 -e TONOMAN_INFERENCE=subscription -e TONOMAN_WORKER_SLOTS=2 `
    -e HOME=/root -e TONOMAN_STATE_ROOT=/root/.tonoman -e "TONOMAN_VERSION=$rel" `
    --secret "tonoman-runtime-worker-token,type=env,target=TONOMAN_WORKER_TOKEN" `
    -v tonoman-runtime-claude:/root/.claude -v tonoman-runtime-state:/root/.tonoman `
    $image node /opt/tonoman/dist/cli.js worker --v2 | Out-Null
  Say "Up. Your runtime will show as online in the Hub within a minute. 'tonomanctl login' signs the agents in to Claude; 'tonomanctl logs' follows it."
}

function Down {
  Check
  Need-Installed
  if ((Exists pod $Pod) -and (OursPod $Pod)) { Pm pod rm -f $Pod | Out-Null; Say "Down. The data is kept; 'tonomanctl up' starts it again." } else { Say "Not running." }
}

function Status {
  Check
  Need-Installed
  if (-not (Exists pod $Pod)) { Say "Not running. 'tonomanctl up' starts it."; return }
  Say (Pm ps --pod --filter "pod=$Pod" --format '{{.Names}}\t{{.Status}}')
  (Pm logs --tail 40 tonoman-runtime-api) -split "`n" | Where-Object { $_ -match 'runtime-api listening|cloud (link|enrol)' } | Select-Object -Last 5 | ForEach-Object { Say $_ }
}

function Logs {
  Check
  Need-Installed
  $which = if ($Arg) { $Arg } else { "api" }
  if ($which -notin "api", "worker", "db") { Fail "usage: tonomanctl logs [api|worker|db]" }
  & $Podman logs -f --tail 100 "tonoman-runtime-$which"
}

function Login {
  Check
  Need-Installed
  & $Podman exec -it tonoman-runtime-worker claude login
}

function Update-Runtime {
  Need-Installed
  if (-not $Arg) { Fail "usage: tonomanctl update <release> - the Hub names the release to move to; nothing updates on its own." }
  if (-not (Valid-Release $Arg)) { Fail "that is not a release tag (letters, digits, '.', '_' and '-' only)." }
  Check
  $set = Read-KeyValues $SettingsEnv
  $set["TONOMAN_RELEASE"] = $Arg
  Write-KeyValues $SettingsEnv $set $SettingsOrder
  Up
}

function Uninstall {
  Check
  if (Exists pod $Pod) {
    if (OursPod $Pod) { Pm pod rm -f $Pod | Out-Null } else { Fail "the pod $Pod was not made by tonomanctl; nothing was removed." }
  }
  foreach ($n in $PSecrets) { Pm secret rm -f $n | Out-Null }
  Remove-Item -Force $SettingsEnv, $ConfigJson -ErrorAction SilentlyContinue
  if ($PurgeData) {
    foreach ($v in $Volumes) { if ((Exists volume $v) -and (OursVolume $v)) { Pm volume rm -f $v | Out-Null } }
    Remove-Item -Force $SecretsEnv -ErrorAction SilentlyContinue
    Say "Uninstalled, and the data is gone: the database, the Claude logins and the secrets. Revoke this runtime in the Hub too, so Cloud knows."
  } else {
    Say "Uninstalled. The data (the database, the Claude logins) and the secrets that open it are kept. Install again to use them, or run 'tonomanctl uninstall -PurgeData' to remove them. Revoke this runtime in the Hub if it is gone for good."
  }
}

switch ($Command) {
  "install" { Install-Runtime }
  "up" { Up }
  "down" { Down }
  "status" { Status }
  "logs" { Logs }
  "login" { Login }
  "update" { Update-Runtime }
  "uninstall" { Uninstall }
  default { Get-Content $PSCommandPath -TotalCount 12 | ForEach-Object { $_ -replace '^# ?', '' }; exit 2 }
}
