import { describe, expect, it } from "vitest";
import { appendSaid } from "./activities";
import { closingText } from "../connector/teams";

describe("appendSaid: words after a tool start a new block", () => {
  it("adds a blank line between the words before a tool and the words after it", () => {
    expect(appendSaid("Let me load the books tool.", "Here's the 2026 summary", true)).toBe("Let me load the books tool.\n\nHere's the 2026 summary");
  });
  it("streams deltas of one block as they are", () => {
    expect(appendSaid("Here's the 20", "26 summary", false)).toBe("Here's the 2026 summary");
    expect(appendSaid("", "Hello", true)).toBe("Hello");
  });
  it("adds nothing when the text already has a break", () => {
    expect(appendSaid("Looking.\n", "Here", true)).toBe("Looking.\nHere");
    expect(appendSaid("Looking.", "\n\nHere", true)).toBe("Looking.\n\nHere");
  });
  it("the Teams close of such a stream is the two blocks, with the whole answer once", () => {
    const streamed = appendSaid("Let me load the books tool.", "Here's the 2026", true);
    expect(closingText(streamed, "Here's the 2026 summary, by month.")).toBe("Let me load the books tool.\n\nHere's the 2026 summary, by month.");
  });
});
