// The real Claude Code runner, with a fake `claude` that prints its environment. Linux only (a shell script as the binary), and
// no database: `npm run test:harness` runs it in a container (scripts/test-harness-in-container.sh).
import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Runner } from "../../harness/claudecode";
import { withHarnessEnv } from "../../harness/turnharnessenv";
import { harnessEnvFor } from "./harnessenv";

describe.skipIf(process.platform === "win32")("the real Claude Code runner", () => {
  it("starts claude with the turn's gateway settings and without the worker's secrets; a run outside the gateway is as in v1", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fakeclaude-"));
    const bin = path.join(dir, "claude");
    await fs.writeFile(
      bin,
      `#!/bin/sh
cat >/dev/null
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s|%s|%s","total_cost_usd":0}\\n' "$ANTHROPIC_BEDROCK_BASE_URL" "$ANTHROPIC_CUSTOM_HEADERS" "\${AWS_SECRET_ACCESS_KEY:-none}"
`,
      { mode: 0o755 },
    );
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    try {
      const runner = new Runner({ local: true, backend: "bedrock", closedShell: true, bin });
      const text = async () => {
        let out = "";
        for await (const e of runner.run({ prompt: "p", sessionId: "s1", cwd: dir } as never)) if ((e as { kind: string }).kind === "done") out = (e as unknown as { final: string }).final;
        return out;
      };
      const env = harnessEnvFor({ inference: "bedrock", apiUrl: "http://api:8080", gatewayToken: "w1.sig" });
      expect(await withHarnessEnv(env, text)).toBe("http://api:8080/v1/llm/bedrock|x-tonoman-gateway-token: w1.sig|none");
      // v1 (no gateway settings, a Bedrock backend that needs the AWS credential itself) is unchanged: it keeps the credential.
      expect(await text()).toBe("||aws-secret");
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
    }
  });
});
