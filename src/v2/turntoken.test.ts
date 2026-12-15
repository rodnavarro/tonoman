// The turn token (docs/v2/contract.md, "The turn token"): `tt1.<claims>.<signature>`. runtime-api mints it when it hands a turn to a worker; Cloud
// checks it. Both sides must agree on every byte, so this file has test vectors that the Cloud repo can copy.
import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";
import { MAX_TURN_TOKEN_SECONDS, TURN_TOKEN_GRACE_SECONDS, mintTurnToken, turnKeyFor, verifyTurnToken, type TurnClaims } from "./turntoken";

const KEY = "0123456789abcdef".repeat(4); // a turn key: 64 hex characters, the signing key is the 32 bytes they stand for
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const claims = { pool: "p1", agent: "00000000-0000-4000-8000-000000000001", user: "U123", turn: "w-1", iat: 1_000_000, exp: 1_000_000 + 1500 };

describe("the format, with vectors that do not use the module's own code", () => {
  it("is `tt1.` + base64url of the claims JSON + `.` + base64url of the HMAC-SHA256 of `tt1.<claims>`", () => {
    const body = b64(JSON.stringify({ v: 1, ...claims }));
    const sig = createHmac("sha256", Buffer.from(KEY, "hex")).update(`tt1.${body}`).digest("base64url");
    expect(mintTurnToken(KEY, claims)).toBe(`tt1.${body}.${sig}`);
  });
  it("the claims have a fixed order and no spaces, so another implementation makes the same bytes", () => {
    const [, body] = mintTurnToken(KEY, claims).split(".");
    expect(Buffer.from(body, "base64url").toString()).toBe('{"v":1,"pool":"p1","agent":"00000000-0000-4000-8000-000000000001","user":"U123","turn":"w-1","iat":1000000,"exp":1001500}');
  });
  it("a frozen vector (a change of the format shows here)", () => {
    expect(mintTurnToken(KEY, claims)).toBe("tt1.eyJ2IjoxLCJwb29sIjoicDEiLCJhZ2VudCI6IjAwMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMSIsInVzZXIiOiJVMTIzIiwidHVybiI6InctMSIsImlhdCI6MTAwMDAwMCwiZXhwIjoxMDAxNTAwfQ.ns-X6hG8U-bvsyejvY9LSnmAZ8MceL22O2AOQOLcnpE");
  });
  it("the turn key is HMAC-SHA256(cloud secret, `turn-key:` + pool id), hex", () => {
    expect(turnKeyFor("cloud-secret", "p1")).toBe(createHmac("sha256", "cloud-secret").update("turn-key:p1").digest("hex"));
    expect(turnKeyFor("cloud-secret", "p1")).not.toBe(turnKeyFor("cloud-secret", "p2"));
  });
});

describe("the signing key is the decoded bytes of the hex turn key", () => {
  it("a token signed with the hex text as the key is refused", () => {
    const body = b64(JSON.stringify({ v: 1, ...claims }));
    const wrong = createHmac("sha256", KEY).update(`tt1.${body}`).digest("base64url");
    expect(verifyTurnToken(KEY, `tt1.${body}.${wrong}`, 1_000_100)).toBeNull();
  });
});

describe("verifyTurnToken", () => {
  const now = 1_000_100;
  const ok = () => mintTurnToken(KEY, claims);
  it("gives the claims back for a good token", () => {
    expect(verifyTurnToken(KEY, ok(), now)).toEqual({ v: 1, ...claims } satisfies TurnClaims);
  });
  it("refuses a wrong key, a changed claim, a changed signature, and a token made of other parts", () => {
    expect(verifyTurnToken("fedcba9876543210".repeat(4), ok(), now)).toBeNull();
    const [p, body, sig] = ok().split(".");
    const other = b64(JSON.stringify({ v: 1, ...claims, agent: "someone-else" }));
    expect(verifyTurnToken(KEY, `${p}.${other}.${sig}`, now)).toBeNull();
    expect(verifyTurnToken(KEY, `${p}.${body}.${sig.slice(0, -2)}AA`, now)).toBeNull();
    expect(verifyTurnToken(KEY, `${p}.${body}.`, now)).toBeNull();
    expect(verifyTurnToken(KEY, `tt2.${body}.${sig}`, now)).toBeNull();
  });
  it("refuses an expired token, and one not yet valid", () => {
    expect(verifyTurnToken(KEY, ok(), claims.exp)).toBeNull(); // at `exp` it is over
    expect(verifyTurnToken(KEY, ok(), claims.exp + 1)).toBeNull();
    expect(verifyTurnToken(KEY, ok(), claims.iat - 120)).toBeNull(); // from a clock far in the future
  });
  it("refuses a token that lives longer than the limit, even when it is signed", () => {
    const long = mintTurnToken(KEY, { ...claims, exp: claims.iat + MAX_TURN_TOKEN_SECONDS + 1 });
    expect(verifyTurnToken(KEY, long, now)).toBeNull();
    const edge = mintTurnToken(KEY, { ...claims, exp: claims.iat + MAX_TURN_TOKEN_SECONDS });
    expect(verifyTurnToken(KEY, edge, now)).not.toBeNull();
  });
  it("never throws, whatever it is given", () => {
    for (const junk of ["", "tt1", "tt1..", "tt1.a.b", "tt1.%%%.%%%", "Bearer x", "x".repeat(10_000), "tt1." + b64("{") + ".x", "tt1." + b64("[]") + ".x", "tt1." + b64('{"v":1}') + ".x"]) {
      expect(() => verifyTurnToken(KEY, junk, now), junk.slice(0, 20)).not.toThrow();
      expect(verifyTurnToken(KEY, junk, now)).toBeNull();
    }
    expect(verifyTurnToken(KEY, undefined as unknown as string, now)).toBeNull();
  });
  it("refuses a claim of the wrong type, even when it is signed", () => {
    for (const bad of [{ ...claims, exp: "x" }, { ...claims, agent: 5 }, { ...claims, user: null }, { ...claims, pool: "" }, { ...claims, turn: "" }]) {
      const body = b64(JSON.stringify({ v: 1, ...bad }));
      const sig = createHmac("sha256", Buffer.from(KEY, "hex")).update(`tt1.${body}`).digest("base64url");
      expect(verifyTurnToken(KEY, `tt1.${body}.${sig}`, now), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("mintTurnToken", () => {
  it("expires at the turn time limit plus the grace, counted from now, when asked for a token for a turn", () => {
    expect(TURN_TOKEN_GRACE_SECONDS).toBe(300);
    const t = mintTurnToken(KEY, { ...claims, iat: 5000, exp: 5000 + 20 * 60 + TURN_TOKEN_GRACE_SECONDS });
    expect(verifyTurnToken(KEY, t, 5001)?.exp).toBe(5000 + 1500);
  });
  it("refuses to mint without a key, or for a person or an agent that is empty", () => {
    for (const bad of ["", "not-hex", KEY.toUpperCase(), KEY.slice(2)]) expect(() => mintTurnToken(bad, claims), bad).toThrow();
    expect(() => mintTurnToken(KEY, { ...claims, agent: "" })).toThrow();
    expect(() => mintTurnToken(KEY, { ...claims, exp: claims.iat })).toThrow(); // already over
  });
});
