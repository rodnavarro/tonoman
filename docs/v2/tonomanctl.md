# tonomanctl for the v2 runtime

`tonomanctl` installs a Tonoman runtime on your own computer and enrols it in Tonoman Cloud. The script is `build/tonomanctl/tonomanctl-v2.sh` (bash) or `build/tonomanctl/tonomanctl-v2.ps1` (PowerShell 7, for Windows). Both do the same: the same pod, names, secrets and checks, and one test suite (`src/tonomanctl-v2.suite.ts`) runs against both.
(The older script, `tonomanctl.sh`, runs a v1 worker pool. It is not changed.)

## What you need

- **Podman 4.4 or newer.** On macOS and Windows, a running `podman machine`. On Linux, Podman works as it is, and rootless.
- **bash**, or on Windows **PowerShell 7** (`pwsh`; install it with `winget install Microsoft.PowerShell`; Windows PowerShell 5.1 stops with a message that says so) with the `.ps1` script. The PowerShell flavour takes `-Cloud URL`, `-Release TAG`, `-NoUp` and `-PurgeData` where bash takes `--cloud`, `--release`, `--no-up` and `--purge-data`. It never runs a settings file (no dot-sourcing, no `Invoke-Expression`): values are read as text and checked, as in bash.
- **A command from the Hub.** It has a one-time token. The token works once and expires.

The script checks all of this first. On a machine that cannot run the runtime, it changes nothing and says what to do.

## Install

```
tonomanctl install <token> [--cloud URL] [--release TAG] [--no-up]
```

1. It checks Podman, and that no name it needs is held by something it did not make.
2. It makes random secrets and saves them in `~/.tonoman/runtime/secrets.env`. Only you can read this file.
3. It makes one pod, `tonoman-runtime`, with three containers: `tonoman-runtime-db` (Postgres), `tonoman-runtime-api` and `tonoman-runtime-worker`. They share the pod's network. The pod publishes no port. Cloud is reached by calls that go out from the pod.
4. runtime-api exchanges the one-time token for the runtime's credential when it starts. It keeps the credential sealed in its database. The installer then deletes the token from its file.
5. If Cloud does not accept the token, the installer says so. It says to mint a new command in the Hub and to run `tonomanctl uninstall --purge-data` first.

The worker uses **your own Claude login**. Run `tonomanctl login` once. The logins stay on your computer, in a volume.

## The other commands

| Command | What it does |
|---|---|
| `status` | Shows the containers, and whether runtime-api is online and linked to Cloud. |
| `logs [api\|worker\|db]` | Follows the log of one container. The default is `api`. |
| `login` | Opens `claude login` in the worker. |
| `up`, `down` | Starts the pod from the saved settings, or stops it. `down` keeps all data. |
| `update <release>` | Moves to the release you name, and keeps all data. Nothing updates on its own. |
| `uninstall` | Removes the pod, the podman secrets and the settings. It **keeps the data** (the database, the Claude logins) and the saved secrets that open it. A later `install` uses them again. |
| `uninstall --purge-data` | Also removes the data and the saved secrets. Use it to enrol as a new runtime. Revoke the old runtime in the Hub too. |

## What it makes, and what it never touches

- A pod, three containers, three volumes (`tonoman-runtime-pgdata`, `-claude`, `-state`) and some podman secrets. Every name starts with `tonoman-runtime`. Each pod, container and volume has the label `tonoman.dev/managed-by=tonomanctl-runtime`.
- It never changes the v1 pod `tonoman`, its volumes, or any other stack on the machine. If a pod or volume has one of its names and no label, it stops and changes nothing.

## Where the secrets are

- The one-time token, the seal key, the database password and the pool tokens are in `~/.tonoman/runtime/secrets.env`. Only you can read it.
- Podman keeps them as **podman secrets**. A container reads each one as an environment variable. So a secret is on no command line, and `podman inspect` shows the name of a secret, not its value.
- The runtime's configuration file (`runtime.json`) has the names of the variables, and no value.

## What is not tested here

- The tests use a fake `podman` that records its arguments. They show what the script asks Podman to do. They do not run a real Podman.
- macOS is not tested.
