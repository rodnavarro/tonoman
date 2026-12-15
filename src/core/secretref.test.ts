// A mounted ref is `<secret>:<key>`. Each part is a name: one path segment, made of letters, digits, `.`, `_` and `-`.
import { describe, it, expect } from "vitest";
import { parseMountRef } from "./secretref";

describe("parseMountRef", () => {
  it("splits a ref of two valid names", () => {
    expect(parseMountRef("tonoman-slack:bot-token")).toEqual({ secret: "tonoman-slack", key: "bot-token" });
    expect(parseMountRef("a.b_c:K.1")).toEqual({ secret: "a.b_c", key: "K.1" });
  });
  it("`.` and `..` are not names", () => {
    for (const ref of ["..:name", ".:name", "name:..", "name:.", "..:..", ".:."]) expect(parseMountRef(ref), ref).toBeUndefined();
  });
  it("a separator, a NUL, a space or an empty part is not a name", () => {
    const bad = ["a/b:c", "a:b/c", "a\\b:c", "a:b\\c", "a\u0000b:c", "a:b\u0000", "a b:c", ":k", "s:", "nocolon", ""];
    for (const ref of bad) expect(parseMountRef(ref), JSON.stringify(ref)).toBeUndefined();
  });
  it("a name that only starts or ends with dots is still a name", () => {
    expect(parseMountRef("..a:b")).toEqual({ secret: "..a", key: "b" });
    expect(parseMountRef("a:b..")).toEqual({ secret: "a", key: "b.." });
  });
});
