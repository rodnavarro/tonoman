import { describe, it, expect } from "vitest";
import { listenHost, listenPort } from "./main";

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

describe("the address runtime-api listens on (TONOMAN_API_HOST)", () => {
  it("not set, or blank (an empty line in a compose file), is every interface as it always was (the image listens inside its own network); a value is used as it is", () => {
    expect(listenHost({})).toBe("0.0.0.0");
    expect(listenHost({ TONOMAN_API_HOST: "" })).toBe("0.0.0.0");
    expect(listenHost({ TONOMAN_API_HOST: "   " })).toBe("0.0.0.0");
    expect(listenHost({ TONOMAN_API_HOST: "127.0.0.1" })).toBe("127.0.0.1");
    expect(listenHost({ TONOMAN_API_HOST: " 10.89.0.1 " })).toBe("10.89.0.1");
  });
  it("a value that is not an address stops the start (nothing is guessed)", () => {
    for (const bad of ["localhost; rm", "a b", "http://x", "x".repeat(300)]) expect(() => listenHost({ TONOMAN_API_HOST: bad }), bad).toThrow(/TONOMAN_API_HOST/);
  });
});
