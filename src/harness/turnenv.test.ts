// A turn's environment: `tonoman` first on the PATH, and this turn's token only (cli.md in Tonoman
// Cloud). Titles start with the rule they prove.
import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { withCli, withLoopbackNoProxy } from "./turnenv";

describe("the turn's tonoman", () => {
  it("CLI-ACTS-AS-SPEAKER the turn's environment finds tonoman first and carries this turn's token, and only this turn's", () => {
    const env = withCli({ PATH: ["/usr/bin", "/bin"].join(path.delimiter), TONOMAN_BRAIN_TOKEN: "someone-else" }, { binDir: "/srv/tonoman/bin", env: { TONOMAN_BRAIN_URL: "http://127.0.0.1:9", TONOMAN_BRAIN_TOKEN: "mine" } });
    expect(env.PATH!.split(path.delimiter)[0]).toBe("/srv/tonoman/bin");
    expect(env.TONOMAN_BRAIN_TOKEN).toBe("mine");
  });
});

describe("a job whose MCP servers go through the worker's local proxy", () => {
  it("the loopback is never sent to the worker's own HTTP proxy: NO_PROXY and no_proxy name 127.0.0.1 and localhost, and what was there is kept", () => {
    expect(withLoopbackNoProxy({ HTTPS_PROXY: "http://proxy:3128" })).toEqual({ HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" });
    const kept = withLoopbackNoProxy({ NO_PROXY: "corp.local, .internal", no_proxy: "other.test,corp.local" });
    expect(kept.NO_PROXY).toBe("corp.local,.internal,other.test,127.0.0.1,localhost");
    expect(kept.no_proxy).toBe(kept.NO_PROXY);
    // already there: not added twice; "*" stays
    expect(withLoopbackNoProxy({ NO_PROXY: "localhost,127.0.0.1" }).NO_PROXY).toBe("localhost,127.0.0.1");
    expect(withLoopbackNoProxy({ NO_PROXY: "*" }).NO_PROXY).toBe("*,127.0.0.1,localhost");
  });
  it("it changes nothing else, and not the environment it was given", () => {
    const base = { PATH: "/usr/bin", NO_PROXY: "a.test" };
    const out = withLoopbackNoProxy(base);
    expect(out.PATH).toBe("/usr/bin");
    expect(base).toEqual({ PATH: "/usr/bin", NO_PROXY: "a.test" });
  });
});
