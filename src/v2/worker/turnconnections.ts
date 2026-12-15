// What the worker's tools (plaud, calendar, meeting-recap) need of a person's connections, in a v2 turn: all of it from Tonoman Cloud's turn routes (connections.ts), with the turn token of
// the tool call that is running. No registry, no pool credential, no secret reference, no refresh token (docs/v2/contract.md, "Connections of a turn").
import type { CalEvent } from "../../worker/calendar";
import type { CalendarFeed } from "../../worker/calendar";
import * as googlecal from "../../worker/googlecal";
import type { CalendarChoice, PlaudLogin } from "../../worker/localtools";
import type { PlaudCreds } from "../../worker/recap";
import { withoutRefresh, type createConnections } from "./connections";

type Conns = ReturnType<typeof createConnections>;
const ICS_PREFIX = "turn-ics:";
/** The words `pickLogin` reads as the person's own login. */
const RESERVED = new Set(["mine", "my own", "my plaud", "own"]);

export function createTurnConnections(o: {
  connections: Conns;
  /** The turn token of the tool call that is running (`currentTurnToken`). */
  turnToken: () => string | undefined;
  /** Reads a Google calendar with an access token. Tests give their own. */
  googleEvents?: (accessToken: string, feed: CalendarFeed, from: number, to: number, allDay?: boolean) => Promise<CalEvent[]>;
}) {
  const googleEvents =
    o.googleEvents ?? (async (accessToken, feed, from, to, allDay) => googlecal.eventsFromGoogle(await googlecal.listEvents(accessToken, from, to), { kind: feed.kind, alias: feed.alias }, { allDay }));

  return {
    /** The logins this person has, from what Cloud lists for this turn: "mine" when they have their own, and each connected shared login by its label. Nobody ("-") has no own login. */
    async plaudLogins(speaker: string): Promise<PlaudLogin[]> {
      const token = o.turnToken();
      if (!token) return [];
      const out: PlaudLogin[] = [];
      for (const c of (await o.connections.list(token, "plaud")).filter((x) => x.status === "connected")) {
        if (c.scope === "mine") {
          if (speaker !== "-") out.push({ label: "mine", user: speaker, own: true });
        } else if (!RESERVED.has(c.label.trim().toLowerCase())) out.push({ label: c.label }); // a shared login called "mine" would be taken for the person's own: it is not offered
      }
      return out;
    },

    /** The calendars that are this person's own (their google and ics connections, scope "mine", connected), by their label. Nobody ("-") has none. */
    async calendarOwn(speaker: string): Promise<{ label: string; kind: string; alias: string }[]> {
      const token = o.turnToken();
      if (!token || speaker === "-") return [];
      const out: { label: string; kind: string; alias: string }[] = [];
      for (const kind of ["google", "ics"] as const) {
        for (const c of await o.connections.list(token, kind)) if (c.kind === kind && c.scope === "mine" && c.status === "connected") out.push({ label: c.label || `${kind} ${c.alias}`, kind, alias: c.alias });
      }
      return out;
    },

    /** The Plaud credentials behind a login the person may use, or undefined when it is not connected. "mine" is the person's own and is never another person's. */
    async plaudCreds(agent: string, login: PlaudLogin): Promise<PlaudCreds | undefined> {
      const token = o.turnToken();
      if (!token) return undefined;
      const all = await o.connections.list(token, "plaud");
      const label = login.label.toLowerCase();
      const found =
        label === "mine"
          ? all.find((c) => c.scope === "mine")
          : (all.find((c) => c.label.toLowerCase() === label && c.scope !== "mine") ?? (label === "shared" && all.filter((c) => c.scope === "shared").length === 1 ? all.find((c) => c.scope === "shared") : undefined));
      if (!found) return undefined;
      let got;
      try {
        got = await o.connections.accessToken(token, "plaud", found.alias);
      } catch (e) {
        if (/^login_expired/.test((e as Error).message)) return undefined; // the person connects it again: to the tool it is "not connected"
        throw e;
      }
      if (!got) return undefined;
      // The old captured bearer keeps its stored JSON (the bearer and the app headers); an OAuth login is the access token, which Cloud keeps fresh.
      if (got.token && typeof got.token.authorization === "string") return { tokenJson: JSON.stringify(withoutRefresh(got.token)) };
      return { tokenJson: "", cliAgent: agent, accessToken: got.accessToken };
    },

    /** The calendars to read. A feed holds no address that is a secret: google has none, an ics feed has a name that `fetchIcs` understands. */
    async feeds(choices: CalendarChoice[]): Promise<CalendarFeed[]> {
      return choices.filter((c) => c.kind === "google" || c.kind === "ics").map((c) => (c.kind === "google" ? { kind: "google", alias: c.alias, url: "" } : { kind: "ics", alias: c.alias, url: ICS_PREFIX + c.alias }));
    },

    /** The text of an ics feed, from Cloud, which keeps the address. */
    async fetchIcs(url: string): Promise<string> {
      if (!url.startsWith(ICS_PREFIX)) throw new Error("not a feed of this turn");
      const alias = url.slice(ICS_PREFIX.length);
      const token = o.turnToken();
      const text = token ? await o.connections.icsFeed(token, alias) : undefined;
      if (text === undefined) throw new Error(`ics/${alias}: not connected`);
      return text;
    },

    /** A Google calendar's events, with the short-lived access token Cloud refreshed. */
    async google(feed: CalendarFeed, from: number, to: number, allDay?: boolean): Promise<CalEvent[]> {
      const token = o.turnToken();
      const got = token ? await o.connections.accessToken(token, "google", feed.alias) : undefined;
      if (!got) throw new Error(`google/${feed.alias}: not connected`);
      return googleEvents(got.accessToken, feed, from, to, allDay);
    },
  };
}
