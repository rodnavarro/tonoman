import { describe, it, expect } from "vitest";
import { listenPort } from "./main";

describe("the port of runtime-api", () => {
  it("a blank or unset PORT is the default 8080, never 0 (a random port that nothing knows)", () => {
    expect(listenPort({})).toBe(8080);
    expect(listenPort({ PORT: "" })).toBe(8080);
    expect(listenPort({ PORT: "   " })).toBe(8080);
  });
  it("a real port is taken as it is", () => {
    expect(listenPort({ PORT: "18810" })).toBe(18810);
    expect(listenPort({ PORT: " 8080 " })).toBe(8080);
  });
  it("a value that is not a port stops the start and names the value", () => {
    for (const bad of ["0", "-1", "65536", "80.5", "abc", "8080x"]) expect(() => listenPort({ PORT: bad }), bad).toThrow(/PORT must be a port number/);
  });
});
