// On a v2 worker the Plaud login of a recap is read from Tonoman Cloud for the work item that runs (a short-lived access token), not from the worker's own files. The voice flow is wired once from the
// roster (`wireVoice`); for the length of one work item this overlay puts that item's login into the flow's settings. Outside an item there is no overlay, and `overlayVoice` returns the flow as it is
// (v1 does not change). No copy of `accountsOf` or `accountFor`: the overlay only fills `accounts` or `creds`, which they read.
import { AsyncLocalStorage } from "node:async_hooks";
import type { VoiceConfig } from "./activities";
import type { PlaudCreds } from "./recap";

export interface PlaudOverlay {
  /** Per person: the item is for one person (`user`), and the poll's accounts are exactly that person's, as the flow was wired (their chat id, their floor), with the login of this item. Shared: the flow's one login is this item's login. */
  perPerson: boolean;
  user?: string;
  creds: PlaudCreds;
}

const store = new AsyncLocalStorage<PlaudOverlay>();

export function withPlaudAccount<T>(o: PlaudOverlay | undefined, fn: () => Promise<T>): Promise<T> {
  return o ? store.run(o, fn) : fn();
}

export function currentPlaudAccount(): PlaudOverlay | undefined {
  return store.getStore();
}

/** The login of this work item when it has one (a v2 item), else what `fallback` finds (v1: the worker's own files). For code that reads Plaud outside the voice flow, such as the recap prompt. */
export async function overlayCreds<T extends PlaudCreds | undefined>(fallback: () => Promise<T>): Promise<PlaudCreds | T> {
  const o = store.getStore();
  return o ? o.creds : fallback();
}

/** The voice flow as this work item sees it. The same object when there is no overlay. */
export function overlayVoice(v: VoiceConfig | undefined): VoiceConfig | undefined {
  const o = store.getStore();
  if (!v || !o) return v;
  if (!o.perPerson) return { ...v, accounts: undefined, creds: o.creds };
  // The person as the flow was wired: nobody else's account, and none for a person the flow does not know (no chat id to tell them): the poll then finds nothing.
  const mine = (v.accounts ?? []).filter((a) => a.user === o.user).map((a) => ({ ...a, creds: o.creds }));
  return { ...v, accounts: mine, creds: mine[0]?.creds ?? v.creds };
}
