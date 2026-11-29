import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const chart = path.resolve(__dirname, "../../deploy/helm/tonoman-runtime");
const hasHelm = spawnSync("helm", ["version", "--short"]).status === 0;

/** `helm template` with the least values a release needs. */
function render(extra: string[]): string {
  const base = [
    "template", "t", chart,
    "--set", "database.existingSecret=db",
    "--set", "inference.defaultModel=m",
    "--set", "inference.bedrock.region=r",
    "--set", "pools[0].name=default",
    "--set", "pools[0].appTokenSecret=app",
  ];
  const r = spawnSync("helm", [...base, ...extra], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

describe.skipIf(!hasHelm)("runtime chart: the image", () => {
  const digest = "sha256:" + "a".repeat(64);

  it("pins the image by digest when one is set, and the version label stays a valid label", () => {
    const out = render(["--set", "image.tag=pr-31", "--set", `image.digest=${digest}`]);
    expect(out).toContain(`image: ghcr.io/rodnavarro/tonoman:pr-31@${digest}`);
    const labels = [...out.matchAll(/app\.kubernetes\.io\/version: "([^"]*)"/g)].map((m) => m[1]);
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l).toMatch(/^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/);
  });

  it("uses the tag alone when there is no digest", () => {
    expect(render(["--set", "image.tag=v2.0.0"])).toMatch(/image: ghcr\.io\/rodnavarro\/tonoman:v2\.0\.0\r?\n/);
  });

  it("cuts a long tag to 63 characters for the label", () => {
    const out = render(["--set", `image.tag=${"x".repeat(80)}`]);
    expect(out).toContain(`app.kubernetes.io/version: "${"x".repeat(63)}"`);
  });
});
