// On a v2 worker the Plaud login of a recap is read from Tonoman Cloud for the work item that runs (a short-lived access token), not from the worker's own files. The voice flow is wired once from
// the roster; for the length of one work item this overlay puts that item's login into the flow's settings (docs/v2/contract.md, "Per-person polls"). Without an overlay nothing changes (v1).
import { describe, it, expect } from "vitest";
import { overlayVoice, withPlaudAccount, currentPlaudAccount, overlayCreds } from "./voiceoverlay";
import { accountsOf, accountFor } from "./activities";
import type { VoiceConfig } from "./activities";

const base = (over: Partial<VoiceConfig> = {}) =>
  ({ creds: { tokenJson: "", cliAgent: "bot" }, floorMs: 1000, calendars: [], brainDir: "/b", transcribe: [], summarize: [], vocab: "", ...over }) as unknown as VoiceConfig;
const mine = { user: "acct-1", creds: { tokenJson: "", cliAgent: "bot", cliUser: "acct-1" }, notifyUser: "U1", floorMs: 5000 };
const other = { user: "acct-2", creds: { tokenJson: "", cliAgent: "bot", cliUser: "acct-2" }, notifyUser: "U2", floorMs: 7000 };
const login = { tokenJson: "", cliAgent: "bot", accessToken: "pl.A" };

describe("overlayVoice", () => {
  it("with no overlay it is the very same object (v1 is untouched)", () => {
    const v = base();
    expect(overlayVoice(v)).toBe(v);
    expect(overlayVoice(undefined)).toBeUndefined();
  });
  it("a person: the poll's accounts are exactly that person as the flow was wired (their chat id, their floor) with this item's login; the other members are not there", async () => {
    const v = base({ accounts: [mine, other] });
    const o = await withPlaudAccount({ perPerson: true, user: "acct-1", creds: login }, async () => overlayVoice(v)!);
    expect(accountsOf(o)).toEqual([{ ...mine, creds: login }]);
    expect(accountFor(o, "acct-1")).toEqual({ ...mine, creds: login });
    expect(v.accounts).toEqual([mine, other]); // the wired flow itself is not changed
  });
  it("a person the flow does not know (no chat id, connected after the wiring): no account at all, never somebody else's", async () => {
    const v = base({ accounts: [mine, other] });
    const o = await withPlaudAccount({ perPerson: true, user: "acct-9", creds: login }, async () => overlayVoice(v)!);
    expect(o.accounts).toEqual([]);
  });
  it("a shared account: the flow's one login is this item's login; the flow has no per-person accounts", async () => {
    const o = await withPlaudAccount({ perPerson: false, creds: login }, async () => overlayVoice(base())!);
    expect(o.creds).toEqual(login);
    expect(o.accounts).toBeUndefined();
    expect(accountsOf(o)).toHaveLength(1);
  });
  it("it lasts for the work item only: not before, not after, and two items at once do not see each other's login", async () => {
    expect(currentPlaudAccount()).toBeUndefined();
    const seen: (string | undefined)[] = [];
    await Promise.all(
      ["pl.A", "pl.B"].map((tk) =>
        withPlaudAccount({ perPerson: true, user: "acct-1", creds: { ...login, accessToken: tk } }, async () => {
          await new Promise((r) => setTimeout(r, tk === "pl.A" ? 30 : 5));
          seen.push(overlayVoice(base({ accounts: [mine] }))!.accounts![0].creds.accessToken);
        }),
      ),
    );
    expect(seen.sort()).toEqual(["pl.A", "pl.B"]);
    expect(currentPlaudAccount()).toBeUndefined();
  });
});

describe("overlayCreds (the recap prompt reads Plaud outside the voice flow)", () => {
  it("inside an item with a login it answers that login and never asks the worker's files; outside, it asks them", async () => {
    let asked = 0;
    const files = async () => (asked++, { access: "from-files" } as never);
    const mine = { access: "from-cloud" } as never;
    expect(await withPlaudAccount({ perPerson: false, creds: mine }, () => overlayCreds(files))).toBe(mine);
    expect(asked).toBe(0);
    expect(await overlayCreds(files)).toEqual({ access: "from-files" });
    expect(asked).toBe(1);
  });
});
