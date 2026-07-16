[[_TOC_]]

# Track: image-split — separate gateway/agent images, a generic agent, boot-tools

**Status: design draft, 2026-07-16 — review gate before code.** Harness-neutral, tenant-agnostic.

An agent's cloud deployment today runs **two pods from one image** — the gateway (`cli.js … up`)
and the agent runtime (`cli.js runtime`) share a **per-agent** image (`<agent>:<tag>`) built by a
bespoke `deploy/<agent>-image/` that **bakes the domain CLI in**. That couples three things that
should move independently:

1. **Platform code and agent payload** — a connector/streaming fix (gateway code) forces a
   rebuild + retag of **every agent's** image, even though the fix is byte-identical across them.
   (This is exactly what the Marshall streaming fix cost: rebuild Marshall, rebuild Sapien,
   push both, bump both — O(agents) work for one platform bug.)
2. **The two roles** — the gateway drives the agent over HTTP (`claude-code-http`; the gateway
   config points at `http://<agent>:<runtimePort>`). **The gateway never execs a model locally**,
   so it needs neither the Claude Code CLI nor inference credentials — yet the merged image ships
   both into the gateway pod (dead weight + needless attack surface).
3. **The domain tool and the runtime** — baking a per-agent domain CLI into the image means a
   tool bump is an image rebuild, and every agent is a *different* image for what A11 says should
   be **one per-runtime image**.

This track splits them:

- **`tonoman/gateway:<ver>`** — lean, shared, generic. Base + tonoman `dist`, run as `up`. No
  Claude Code CLI, no domain tools, no inference creds. One image for the whole fleet.
- **`tonoman/agent:<ver>`** — the **generic per-runtime image** (A11's `images/claudecode`,
  promoted to carry `dist` + run `runtime`). No baked domain CLI, no baked identity. Same image
  for every claude-code agent.
- **Boot-tools** — an agent declares the domain tools it needs; the runtime **installs them at
  agent init** (from the brain repo / a pinned manifest) onto the config volume / PATH, **instead
  of** baking them. Escape hatch: an operator MAY still `FROM tonoman/agent` and bake — boot-tools
  is the default, baking is opt-in.

Net effect: a platform fix rebuilds **one** gateway image and bumps **one** tag fleet-wide; a
domain-tool change touches **one** boot-tools manifest and **no** image build; an agent is
defined at runtime by its brain repo + boot-tools, not by a bespoke image.

> **Run:** `npm test` → image-split unit/contract tests (image role resolution, boot-tools
> manifest parse/install-plan, fail-closed, settings merge). **FREE** — no container, no tokens.
> The real payoff (one gateway rebuild fixes the fleet) is a deploy-topology property, verified by
> the migration scenario + a live smoke, not by a unit test alone.

> **Empirical basis (verified 2026-07-16, this repo + the deployed charts):** both Deployments in
> `helm/apps/<agent>` reference the *same* `{{ image.repository }}:{{ image.tag }}` and differ only
> by `command` (`… up` vs `… runtime`); the gateway configmap drives the agent over HTTP at
> `runtimePort`; `images/claudecode` is already a generic per-runtime image (base + `@anthropic-ai/
> claude-code`), while the cloud per-agent images add `dist` + the baked domain CLI on top.

> **Architecture:** evolves [§ A11 — roster, identity & the per-runtime image](../../architecture.md#a11--agent-roster-identity--config-plug)
> (the "image is per-runtime, not per-agent" principle, extended to a **role split** + boot-tools) ·
> [§ A2 — harness plug] (agent image owns the harness CLI; gateway image does not) ·
> [§ A13 — brokered runtime] (boot-tool install is a substrate-executed init step). Scenarios state
> behavior only; the arch subsection (A11 evolution / A15) is extracted at implementation.

---

## Image topology — SPEC

### `imgsplit-two-images` — gateway and agent run from separate images
- Given a deployed agent,
- Then the **gateway pod** runs `tonoman/gateway:<ver>` and the **agent pod** runs
  `tonoman/agent:<ver>` — **two distinct images**, not one image with two entrypoints.
- The chart exposes them independently: `gateway.image.{repository,tag}` and
  `agent.image.{repository,tag}` (no single shared `image.tag` driving both).
- _Arch: A11 (role split), A2._

### `imgsplit-gateway-lean` — the gateway image carries no brain and no tools
- Given the gateway drives the agent over HTTP (`claude-code-http`) and never execs a model,
- Then `tonoman/gateway` contains **base + tonoman `dist` only** — **no** `@anthropic-ai/claude-code`
  CLI, **no** domain CLI, **no** inference credentials — and boots as `cli.js … up`.
- A model/inference dependency appearing in the gateway image is a **defect** (dead weight +
  attack surface): the gateway's job is transport + routing, not reasoning.
- _Arch: A1 (gateway = connector/router), A2._

### `imgsplit-gateway-shared` — one gateway image for the whole fleet
- Given a connector/streaming/router fix (pure gateway code),
- When `tonoman/gateway` is rebuilt once and its tag bumped,
- Then **every** agent picks up the fix by referencing the new gateway tag — **no per-agent image
  rebuild**. The gateway tag is **hoistable to a single fleet-wide value** (e.g. one
  `app-of-everything` parameter) so the bump is one line for all agents.
- The gateway image contains **zero per-agent content** — nothing about it varies by tenant.
- _Arch: A11 (generic platform image)._

### `imgsplit-agent-generic` — the agent image is the generic per-runtime image
- Given the claude-code runtime,
- Then `tonoman/agent` is the **A11 per-runtime image**: base + git/ssh + tonoman shims + the
  Claude Code CLI + tonoman `dist` (for `runtime`) — and bakes **no** domain CLI and **no**
  per-agent identity/skills. Two agents on this harness run the **same** agent image.
- Identity/persona/skills/memory arrive at runtime (brain-repo clone → `identity/`, config volume →
  `~/.claude`), exactly as A11 already specifies; the split removes the *last* baked per-agent
  artifact (the domain CLI, → boot-tools below).
- _Arch: A11 (image per-runtime; identity/skills at runtime), A2._

## Boot-tools — SPEC

### `boottool-declares` — an agent declares its domain tools, doesn't bake them
- Given an agent needs a domain CLI (a warehouse client, a CRM client, …),
- Then it **declares** that tool in a **boot-tools manifest** carried in its brain repo / agent
  config — `{ name, source (pinned), version/checksum, install }` — a harness-neutral declaration
  of *intent*, not a Dockerfile.
- _Arch: A11 (per-agent config in the volume), A13._

### `boottool-installs-at-init` — the runtime installs boot-tools before serving turns
- Given a boot-tools manifest,
- When the agent initializes (before it accepts its first turn),
- Then the runtime **installs each declared tool onto the config volume / PATH** where the agent's
  skills expect it, from the pinned source. Install is **idempotent** (safe every boot; a
  tool already present + matching the pin is a no-op) and runs off the **persistent volume**, so a
  pod restart doesn't reinstall from scratch.
- _Arch: A13 (substrate-executed init), A11 (config volume)._

### `boottool-pinned` — boot-tools are pinned + verified (reproducible, no drift)
- Given a boot-tool `source`,
- Then it is **version- or checksum-pinned**, and the install **verifies** the artifact against the
  pin — a mismatch fails the install (a tool cannot silently drift under the agent). Mirrors the
  baked-`pup` checksum-verify posture, moved to init.
- _Arch: A13._

### `boottool-fail-closed` — a missing/failed boot-tool blocks readiness, loudly
- Given a declared boot-tool that cannot be installed or verified at init,
- Then the agent **does not become ready** — it refuses to serve turns half-equipped (an agent
  silently missing its domain CLI would degrade to *describing* work instead of doing it, the same
  failure class as A2's undiscovered skill). The failure surfaces in health (A12) with the tool
  named. Fail **closed**, not silently degraded.
- _Arch: A12 (health), A2._

### `boottool-extend-escape-hatch` — baking is still allowed, as an explicit opt-in
- Given an operator who wants a tool baked (air-gapped install, heavy native deps, …),
- Then they MAY `FROM tonoman/agent` and bake it into an extend layer; the agent then declares
  **no** boot-tool for it. Boot-tools (default) and a baked extend layer (opt-in) resolve to the
  **same on-PATH contract** the skills call — the skill is identical either way.
- The default path stays "same generic image for everyone"; extending is a named deviation, never
  required.
- _Arch: A11._

### `boottool-composes-with-brain-clone` — boot-tools and identity/skills both land at init
- Given the agent already clones its brain repo (identity/skills/memory) at init (A11),
- Then boot-tool install and the brain clone **coexist**: both complete before first-turn
  readiness, in either order, without clobbering each other (boot-tools → PATH/config volume,
  brain → `identity/` + `config/skills/`). Two writers of the init sequence, one ready gate.
- _Arch: A11._

## Migration — SPEC

### `imgsplit-migration` — existing baked-per-agent agents move over with no loss of function
- Given the deployed agents currently on bespoke baked `<agent>:<tag>` images,
- When each moves to `{ tonoman/gateway:<ver>, tonoman/agent:<ver> + boot-tools }`,
- Then every agent keeps **full function**: its domain CLI is on PATH (via boot-tools), its
  identity/skills/memory are unchanged (brain clone), and its persistent volumes (credential store,
  memory, tool cache) carry across. The bespoke `deploy/<agent>-image/` builds are **retired**.
- Rollback is per-agent (pin the old baked image tag) until every agent is proven on the split.
- _Arch: A11, A2._

### `imgsplit-tag-independence` — gateway and agent versions move on independent axes
- Given the split,
- Then a **connector/gateway fix** bumps only `gateway.image.tag` (fleet-wide, one value); a
  **runtime/harness bump** (new Claude Code CLI) bumps only `agent.image.tag`; a **domain-tool
  change** bumps only that agent's boot-tools manifest — **each touches nothing the others own**.
- The three axes (platform-transport / runtime / per-agent-tooling) version separately, which is
  the whole point: a platform fix is no longer O(agents) rebuilds.
- _Arch: A11._
