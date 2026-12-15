// RULE: no write transaction of runtime-api waits for anything but the database. A transaction that stays open holds back the events of EVERY chat of the server (the push of events sends only rows of finished
// transactions: docs/v2/contract.md, "No event is lost to a slow writer"). This test reads each file of src/v2 that opens a transaction and checks that no wait (network, timer, process, file) sits between
// its BEGIN and its COMMIT/ROLLBACK.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..");
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : n.endsWith(".ts") && !n.endsWith(".test.ts") ? [join(dir, n)] : []));
const WAITS = /\b(fetch|setTimeout|setInterval|sleep|spawn|exec|execFile|readFile|readFileSync|writeFile|request|sendMessage)\s*\(|\bclient\.\w+\(/;
const BEGIN = /query\(\s*["'`]BEGIN["'`]/g;
const END = /query\(\s*["'`](COMMIT|ROLLBACK)["'`]/;

describe("short write transactions", () => {
  it("there are transactions to look at (the scan finds the known ones)", () => {
    const found = files(root).filter((f) => BEGIN.test(readFileSync(f, "utf8")) || /inTransaction\(/.test(readFileSync(f, "utf8")));
    BEGIN.lastIndex = 0;
    expect(found.map((f) => f.replace(/\\/g, "/").split("src/v2/")[1]).sort()).toEqual(expect.arrayContaining(["db/migrations.ts", "jobs/routes.ts", "queue/conversation.ts", "queue/schedules.ts", "queue/skillruns.ts", "queue/work.ts"]));
  });
  for (const f of files(root)) {
    const text = readFileSync(f, "utf8");
    const name = f.replace(/\\/g, "/").split("src/v2/")[1]!;
    for (const m of text.matchAll(BEGIN)) {
      it(`${name} at ${text.slice(0, m.index).split("\n").length}: nothing but the database between BEGIN and its end`, () => {
        const after = text.slice(m.index! + m[0].length);
        const endAt = after.search(END);
        expect(endAt).toBeGreaterThan(-1);
        const body = after.slice(0, endAt).split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
        // `migrations.ts` runs `c.query(m.sql)`: startup only, one statement list. `connect(` is not here: the one connect of these files is before BEGIN.
        expect(body.match(WAITS)?.[0] ?? null).toBeNull();
      });
    }
  }
  it("the transaction helper of the conversation queue is used with database calls only", () => {
    const text = readFileSync(join(root, "queue/conversation.ts"), "utf8");
    for (const m of text.matchAll(/inTransaction\(db, async \(c\) => \{([\s\S]*?)\n  \}\);/g)) {
      const body = m[1]!.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
      expect(body.match(WAITS)?.[0] ?? null).toBeNull();
    }
  });
});
