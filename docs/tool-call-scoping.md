[[_TOC_]]

# Design: Per-caller tool-call scoping (OAuth machine flow, Zitadel reference)

**Status: design draft, 2026-07-16 — review gate before scenarios/code.** Company-agnostic
and harness-neutral: this document names only `gateway`, `agent`, `caller`, `tool`, and
`IdP`. No tenant, agent, or channel is special-cased.

This is the design for making a tonoman agent **react per-caller** — the same agent, driven
by many people through one channel, must run each person's tool calls **as that person**,
against **only what that person is allowed to touch**, and must not be able to **forge** whose
behalf it is acting on. It captures the shape agreed in design; the SBE scenario track and the
harness tests come later.

Out of scope, deliberately: **inference identity stays agent-owned** (see § 7). This design
scopes *tools*, not *the brain*.

---

## 1. The problem

Today an agent's tools run under **one identity** — the agent's. Its baked domain CLI talks to
the downstream system with **service credentials brokered by the substrate**
(A13 § "Secret brokering"): the agent holds nothing, the broker injects one set of creds. That
is correct for a single-operator agent. It breaks the moment **many callers** share one agent:

- Every caller gets the **same** downstream reach — there is no "you may query your own
  warehouse schema but not payroll."
- The downstream system sees **one principal** (the service), so its own row-level / role
  policies can't distinguish callers, and its audit log attributes everything to the service.
- The channel hands us a **caller identifier as data** (`from.name`, a handle), and a model
  that could be prompt-injected or simply mistaken must never be trusted to assert *who it is
  acting for*.

We need the agent to carry a **verified caller principal** into each tool call, and downstream
tools to authorize on **that principal**, with the model structurally unable to change it.

## 2. Two things people conflate — identity vs. a token a tool will honor

The channel already proves **who the human is**, cryptographically:

- A Teams / Bot Framework activity arrives with a **signed JWT** (validated against Bot
  Framework's OpenID metadata). For an AAD user it carries a **stable** `from.aadObjectId` +
  `tenantId`. That is **not** free text — it is asserted by the platform, not by the message
  body, and not by the model.

So identity-of-caller is largely **already in hand** for a validated single-tenant bot. But —
and this is the crux the design turns on:

> **A verified channel identity means nothing to a downstream tool.** `aadObjectId` is not a
> credential a warehouse, a CRM, or an internal API will accept or authorize on. It proves
> *who*, not *may-do-what-here*.

So the IdP flow (**Zitadel** for us) is **not** "find out who they are" — the channel answers
that. Its job is **token exchange**: turn a verified channel identity into **a representation
the tools actually honor** — a short-lived, audience-scoped access token that carries the
caller's roles/grants, that the downstream system's own authz evaluates. Identity → an
authorization credential the tool accepts. That translation is the whole point of § 5–6.

## 3. The crux: the principal is injected **below the model's reach**

Everything else is mechanism; this is the invariant that makes it *safe*:

> The resolved caller principal, and any per-caller downstream token, enter the tool call as
> an **ambient, request-scoped credential the model can neither see nor set** — never as a
> tool argument the model chose.

Concretely:

- The **gateway** resolves the caller (§ 4) *before* the turn runs, out of band of the model.
- It stamps the resolution into the turn's tool-execution environment — a per-turn env var /
  a per-turn secret file the broker injects host-side (the A13 secret-brokering seam), **not**
  into the prompt, **not** as a visible flag.
- The **CLI contract** (§ 8): a tool **reads its caller from the ambient credential and
  ignores any model-supplied `--principal`/`--session`**. The session is **found**, never
  **passed**.

If the model literally cannot handle its own identity claim, it cannot forge it — no amount of
prompt injection or "act as user X" reasoning reaches the principal. Redis and Zitadel then
only *map* that injected principal to capabilities; they are not what makes it unforgeable.
The unforgeability lives at the **injection point**.

This mirrors A13's design gate ("the agent never holds the project's secrets") — extended from
*one* service secret to *per-caller* secrets, keyed by a verified principal.

## 4. Session lifecycle (redis, TTL, keyed on a verified subject)

```
inbound activity ──▶ gateway
   │  (1) validate channel JWT → external id = {aadObjectId, tenantId}   [never from.name]
   │  (2) session = redis.get(external id)
   │        ├─ present & unexpired ──────────────────────────▶ resolve principal, run turn (§ 3 injection)
   │        └─ absent / expired
   │              (3) PARK the turn
   │              (4) mint a Zitadel auth link, state-bound to {external id, conversation}
   │              (5) send the link to the caller in-channel  ("authenticate to continue")
   │                        … caller completes browser login/consent …
   │              (6) Zitadel → gateway /auth/callback?code&state
   │              (7) exchange code → caller ID/access token  (verified sub = Zitadel principal)
   │              (8) first time: LINK external id ↔ zitadel sub  (account-linking record)
   │              (9) mint per-tool downstream tokens (§ 6), store session in redis w/ TTL
   │             (10) RESUME the parked turn
```

- **Key on the verified subject**, never on anything model-supplied. `external id` (the
  channel's asserted, JWT-backed identifier) is the redis key; the value holds `{ zitadel_sub,
  roles, downstream token material / refresh handle, issued_at, expires_at }`.
- **TTL** matches the shortest safe lifetime of the material it holds (bounded by the caller's
  refresh-token lifetime). On expiry the next turn re-parks (or silently refreshes, § 6) —
  the caller is never left acting on stale grants.
- **Park/resume generalizes the existing auth path.** tonoman already parks a turn to complete
  an agent's *own* OAuth (`authflow` / `authremote`, A2 headless login). This is the same
  machinery aimed at the **caller** instead of the agent: hold the turn, run an out-of-band
  auth, resume. Reuse the seam; don't invent a second one.
- **Account-linking is one-time & explicit.** The first successful flow records `external id ↔
  zitadel sub`. Thereafter the channel identity resolves straight to the Zitadel principal
  without re-consent until the session (or a longer link record) expires. The `state`
  parameter binds the link to the *specific* channel identity + conversation that requested it,
  so a link cannot be completed to attach the wrong account (anti-phishing / anti-replay).

## 5. The Zitadel machine flow (reference IdP)

Zitadel is the reference implementation; the design stays IdP-neutral (§ 9). Three OAuth roles:

**(a) The gateway as a machine identity (client-credentials / JWT-profile).**
The gateway is a Zitadel **service user**. It authenticates machine-to-machine — client
credentials or the JWT-profile grant (a private key it holds as a substrate secret, never in
an agent) — to obtain its **own** service token. This token authorizes the gateway to (i) call
Zitadel management/introspection APIs and (ii) perform **token exchange** on a caller's behalf.
This is the "machine flow" backbone: no human in the loop, the gateway proving *itself* to the
IdP.

**(b) The caller consent flow (authorization code + PKCE, delivered as a link).**
On first contact the gateway builds an **authorization-code + PKCE** URL (Zitadel as the OIDC
provider), carrying a `state` bound to `{external id, conversation}` and a `nonce`. The caller
opens it, authenticates to Zitadel (which may itself federate to the org's Entra/Google — the
gateway doesn't care), consents, and Zitadel redirects to the gateway's `/auth/callback`. The
gateway exchanges the code (with the PKCE verifier) for the caller's **ID token** (verified
`sub`, the principal) and **access/refresh tokens**. *Alternative:* the **Device Authorization
Grant** where a redirect back to a gateway callback is awkward — same outcome, code entered by
the user instead of a redirect.

**(c) Token exchange for downstream audiences (RFC 8693).**
For each tool that needs caller-scoped access, the gateway performs **OAuth 2.0 Token Exchange
(RFC 8693)** at Zitadel: present the gateway's service token **plus** the caller's subject, and
receive a **short-lived access token minted for that specific downstream audience**, carrying
the caller's project roles / user grants as claims. Zitadel's **project roles + user grants**
are the authz source; its **custom claims / actions** shape the token to what the downstream
authorizer reads. *(Confirm Zitadel token-exchange GA status at implementation time; the
fallback is a direct per-audience access token requested with the right `audience`/`scope`
during (b), traded for reach at the cost of one token per tool up front.)*

## 6. Downstream tokens — short-lived, audience-scoped, gateway-held

- **One token per audience, not one god-token.** A token minted for the warehouse is
  `aud: warehouse` and useless against the CRM. Blast radius of a leak is one tool, one caller,
  minutes.
- **Gateway-held, broker-injected.** The gateway holds the token material; the broker injects
  the *currently relevant* token into the turn's tool environment (§ 3). The agent never holds
  or sees raw tokens — same posture as A13 secret brokering, now per-caller.
- **Silent refresh.** While the caller's refresh token is valid, the gateway refreshes
  downstream tokens without re-prompting; only when refresh fails does the next turn re-park
  (§ 4). Cadence is turn-driven, not a busy timer.
- **Zero model tokens.** All of this is HTTP between gateway and IdP/tools — it spends **no
  inference tokens** (the A12 invariant: only an inbound message drives a model turn).

## 7. Inference stays agent-owned (explicitly out of scope)

The **brain** is authenticated **per agent, for all callers** — the agent's own subscription
OAuth or Bedrock creds (A2), unchanged, regardless of who is calling. This design does **not**
introduce bring-your-own-Claude per caller:

- Per-caller subscription inference would mean per-user rate limits/billing, the gateway
  juggling N inference credentials, and every caller needing their own subscription — a
  materially different product.
- **The decision:** if a different inference identity is wanted, that is a **different agent**,
  not a different caller on the same agent. One agent = one brain identity; callers differ only
  in **tool scope**.

So a caller's Zitadel principal governs **what the tools may do on their behalf**, never
**which model account runs the reasoning**.

## 8. The CLI / tool contract (the unforgeability seam, written down)

Any tool that acts on a caller's behalf MUST:

1. **Resolve its caller from the ambient credential** the gateway injected (per-turn env /
   secret path), and **treat any `--principal` / `--session` argument as ignored** (or a hard
   error). The model's input cannot select identity.
2. **Look up the session / validate the token** it was handed; if absent or expired, **fail
   closed** with a clear "not authenticated" — never fall back to service-wide reach.
3. **Present only the audience-scoped token** for the system it targets; never a token minted
   for another audience.
4. **Attribute** the operation to the resolved principal in its own audit trail.

A tool that reads identity from a model-chosen argument is a **contract violation and a
security defect** — the tool-scoping analog of A1's channel-abstraction "contract leak" gate.

## 9. IdP portability (Cognito & others)

The design is OIDC-shaped, not Zitadel-shaped:

- **Cognito** provides the same primitives — Hosted-UI authorization-code, device grant, app
  clients as machine identities, groups → claims for authz. **Caveat:** RFC 8693 token
  exchange is not first-class in Cognito; the audience-scoped-token path (§ 5c fallback) or a
  small gateway-side exchange shim covers it. Noted, not blocking.
- The gateway depends only on: an **OIDC authorization-code+PKCE** flow, a **machine grant**
  for itself, a **roles/grants → claims** mechanism, and **either** token exchange **or**
  per-audience tokens. Any IdP meeting that contract drops in.

## 10. Security invariants (design gates)

- **Principal is never a model-supplied argument** (§ 3, § 8) — the root guarantee.
- **Session key derives from a JWT-asserted channel identity** (§ 4), never from a display
  name or any free-text field the model or a spoofer could set.
- **The consent link is `state`+`nonce`-bound** to the requesting channel identity +
  conversation (§ 4) — no replay, no attaching the wrong account.
- **Downstream tokens are short-lived and audience-scoped** (§ 6) — one leak ≠ full reach.
- **The gateway holds all token material; the agent holds none** (§ 3, § 6) — A13 posture,
  per-caller.
- **Fail closed** everywhere (§ 8) — no session ⇒ no tool reach, never a silent fallback to
  the service identity.
- **Inference identity is orthogonal and agent-owned** (§ 7) — caller scope never selects the
  brain.

## 11. Open questions (resolve before the SBE scenarios)

1. **Authz granularity** — does a session carry coarse roles (the tool self-authorizes on
   claims) or does the gateway pre-compute per-tool capability? Start coarse (roles as claims;
   downstream authorizes), revisit if a tool needs gateway-side capability checks.
2. **Unauthenticated UX** — what may a caller do *before* linking? Proposed: nothing that hits
   a scoped tool; harmless/read-public turns MAY be allowed pre-auth (an agent-level policy),
   but the safe default is park-first.
3. **Session-to-conversation binding** — one session per caller (across conversations) or per
   caller×conversation? Leaning per-caller (the human is the principal), TTL'd.
4. **Refresh-token custody** — where the caller's refresh token lives (redis value vs. a
   sealed store) and its rotation policy.
5. **De-link / revoke** — an operator command to drop a caller's session/link (offboarding),
   and honoring IdP-side revocation.
6. **Multi-channel identity** — when the same human reaches an agent from two channels, do
   their `external id`s both link to one Zitadel `sub`? (The account-linking record in § 4
   already allows N external ids → one sub.)

## 12. Relationship to existing architecture

- **A13 — brokered runtime / secret brokering.** The injection point (§ 3) *is* the A13 broker
  seam, generalized from one service secret to per-caller tokens. Reuse it.
- **A2 — headless auth / park-and-resume.** The caller consent flow (§ 4) reuses the
  turn-parking machinery already built for the *agent's* OAuth.
- **A11 — roster / per-agent config.** Per-caller scoping is a **per-agent opt-in capability**
  (like tool-policy): a single-operator agent leaves it off and behaves exactly as today.
- **A1 — channel abstraction.** The channel supplies the JWT-asserted `external id`; everything
  downstream is channel-neutral, so a second channel contributes only its own identity
  extraction, nothing else.

---

_Next: on approval, extract this into an SBE contracts track (`docs/scenarios/contracts/
tool-call-scoping.md`) with Given/When/Then behaviors + the harness fakes (fake IdP, fake redis,
fake broker injection), then TDD the gateway resolution + CLI contract. Deferred by the operator
("come back to this later")._
