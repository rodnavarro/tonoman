import { describe, it, expect } from "vitest";
import { cleanText } from "./cleantext";

describe("cleanText", () => {
  it("removes control, format and separator characters, makes one line, applies NFKC, and cuts by characters", () => {
    expect(cleanText("a"+String.fromCharCode(10)+"b"+String.fromCharCode(0x202e)+"c"+String.fromCharCode(0x200b)+"d")).toBe("a b c d");
    expect(cleanText(String.fromCharCode(0xff21, 0xff22))).toBe("AB");
    expect(Array.from(cleanText("x".repeat(500)))).toHaveLength(80);
    expect(Array.from(cleanText("x".repeat(500), 10))).toHaveLength(10);
    expect(cleanText(null)).toBe("");
  });
});
