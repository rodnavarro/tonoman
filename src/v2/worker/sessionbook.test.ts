import { describe, expect, it } from "vitest";
import { createSessionBook } from "./sessionbook";
import { sessionIdOf } from "./runtime";

describe("the session a conversation resumes (sessionbook.ts)", () => {
  it("a conversation that resumes gets its key's own id; a new one is new", () => {
    const book = createSessionBook(sessionIdOf);
    expect(book.claim("C1#U1", true)).toEqual({ id: sessionIdOf("C1#U1"), isNew: false });
    expect(book.claim("C2#U1", false)).toEqual({ id: sessionIdOf("C2#U1"), isNew: true });
  });

  it("after a repair (no session on disk), the NEXT turn resumes the repaired session, not the missing one again", () => {
    let t = 1000;
    const book = createSessionBook(sessionIdOf, () => t);
    const missing = book.claim("C1#U1", true).id;
    const fresh = book.reset("C1#U1");
    expect(fresh.isNew).toBe(true);
    expect(fresh.id).not.toBe(missing);
    // Before the book, this was the key's own id again: it failed, and the turn started over, on every turn.
    expect(book.claim("C1#U1", true)).toEqual({ id: fresh.id, isNew: false });
    t = 2000;
    const again = book.reset("C1#U1");
    expect(again.id).not.toBe(fresh.id);
    expect(book.claim("C1#U1", true).id).toBe(again.id);
  });

  it("a repair is per conversation key, and a conversation the queue starts afresh forgets it", () => {
    const book = createSessionBook(sessionIdOf, () => 1);
    const fresh = book.reset("C1#U1");
    expect(book.claim("C1#U2", true).id).toBe(sessionIdOf("C1#U2"));
    expect(book.claim("C1#U1", false)).toEqual({ id: sessionIdOf("C1#U1"), isNew: true });
    expect(book.claim("C1#U1", true).id).not.toBe(fresh.id);
  });

  it("is bounded: the oldest repair is forgotten first", () => {
    let t = 0;
    const book = createSessionBook(sessionIdOf, () => ++t, 2);
    const a = book.reset("A").id;
    book.reset("B");
    book.reset("C");
    expect(book.claim("A", true).id).not.toBe(a);
    expect(book.claim("A", true).id).toBe(sessionIdOf("A"));
  });
});
