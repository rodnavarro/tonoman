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
    // One build, two names: the same digest is in both repositories.
    expect(out).toContain(`image: ghcr.io/rodnavarro/tonoman-api:pr-31@${digest}`);
    expect(out).toContain(`image: ghcr.io/rodnavarro/tonoman-worker:pr-31@${digest}`);
    const labels = [...out.matchAll(/app\.kubernetes\.io\/version: "([^"]*)"/g)].map((m) => m[1]);
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l).toMatch(/^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/);
  });

  it("uses the tag alone when there is no digest", () => {
    const out = render(["--set", "image.tag=v2.0.0"]);
    expect(out).toMatch(/image: ghcr\.io\/rodnavarro\/tonoman-api:v2\.0\.0\r?\n/);
    expect(out).toMatch(/image: ghcr\.io\/rodnavarro\/tonoman-worker:v2\.0\.0\r?\n/);
  });

  it("cuts a long tag to 63 characters for the label", () => {
    const out = render(["--set", `image.tag=${"x".repeat(80)}`]);
    expect(out).toContain(`app.kubernetes.io/version: "${"x".repeat(63)}"`);
  });
});

describe.skipIf(!hasHelm)("runtime chart: the database CA bundle", () => {
  const tag = ["--set", "image.tag=x"];
  const pem = "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----";

  it("makes a ConfigMap from the PEM and gives runtime-api the mount and NODE_EXTRA_CA_CERTS", () => {
    const out = render([...tag, "--set", `database.caBundle.pem=${pem}`]);
    expect(out).toContain("name: t-db-ca");
    expect(out).toContain('NODE_EXTRA_CA_CERTS, value: "/etc/tonoman-ca/ca.pem"');
    expect(out).toContain("mountPath: /etc/tonoman-ca");
  });

  it("uses a ConfigMap that exists, and makes none itself", () => {
    const out = render([...tag, "--set", "database.caBundle.configMap=rds-ca", "--set", "database.caBundle.key=bundle.pem"]);
    expect(out).toContain('configMap: { name: "rds-ca" }');
    expect(out).toContain('value: "/etc/tonoman-ca/bundle.pem"');
    expect(out).not.toContain("t-db-ca");
  });

  it("adds nothing without a bundle, and never the worker", () => {
    const none = render(tag);
    expect(none).not.toContain("NODE_EXTRA_CA_CERTS");
    const withCa = render([...tag, "--set", `database.caBundle.pem=${pem}`]);
    const worker = withCa.split("---").filter((d) => d.includes("kind: Deployment") && d.includes("-worker-"));
    expect(worker.length).toBeGreaterThan(0);
    for (const d of worker) expect(d).not.toContain("NODE_EXTRA_CA_CERTS");
  });
});

describe.skipIf(!hasHelm)("runtime chart: the worker probe", () => {
  const tag = ["--set", "image.tag=x"];
  const workers = (out: string) => out.split("---").filter((d) => d.includes("kind: Deployment") && d.includes("-worker-"));

  it("probes the alive file, which is on a per-pod folder and never on the shared homes volume", () => {
    const out = render([...tag, "--set", "worker.homes.existingClaim=shared"]);
    const w = workers(out);
    expect(w.length).toBeGreaterThan(0);
    for (const d of w) {
      expect(d).toContain("livenessProbe");
      expect(d).toMatch(/"--alive", "90"/);
      expect(d).toContain("TONOMAN_ALIVE_FILE, value: /tmp/tonoman-alive");
      expect(d).toMatch(/name: tmp\r?\n\s+emptyDir/);
    }
  });

  it("can be turned off, and the max age can be set", () => {
    expect(workers(render([...tag, "--set", "worker.liveness.enabled=false"])).join("")).not.toContain("livenessProbe");
    expect(workers(render([...tag, "--set", "worker.liveness.aliveMaxAgeSeconds=120"])).join("")).toMatch(/"--alive", "120"/);
  });

  it("checks the database certificate fully, and restarts runtime-api when the CA text changes", () => {
    const es = ["--set", "externalSecrets.storeRef.name=s", "--set", "externalSecrets.database.enabled=true", "--set", "externalSecrets.database.remoteKey=k"];
    expect(render([...tag, ...es])).toContain("sslmode=verify-full");
    const sum = (pem: string) => render([...tag, "--set", `database.caBundle.pem=${pem}`]).match(/checksum\/db-ca: (\w+)/)?.[1];
    expect(sum("AAA")).toBeTruthy();
    expect(sum("AAA")).not.toBe(sum("BBB"));
  });
});

describe.skipIf(!hasHelm)("runtime chart: the Secrets that a pod reads by reference", () => {
  const names = (which: "worker" | "api") => ["--set", `${which}.secretMounts.names={slack.a,slack-a,Other_b}`, "--set", "image.tag=t"];
  it("adds nothing when no name is listed", () => {
    const out = render(["--set", "image.tag=t"]);
    expect(out).not.toContain("TONOMAN_SECRETS_DIR");
    expect(out).not.toContain("tonoman-secrets");
  });
  it.each(["worker", "api"] as const)("%s: a Secret name that Kubernetes would refuse as a volume name (a dot, an upper-case letter) is mounted under a safe volume name, and two names that differ only by a dot or a dash do not collide", (which) => {
    const out = render(names(which));
    const vols = [...out.matchAll(/- name: (secret-[^\s]+)\s+secret: \{ secretName: "([^"]+)" \}/g)].map((m) => ({ volume: m[1], secret: m[2] }));
    expect(vols.map((v) => v.secret)).toEqual(["slack.a", "slack-a", "Other_b"]);
    for (const v of vols) expect(v.volume, v.secret).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
    expect(new Set(vols.map((v) => v.volume)).size).toBe(3);
    // the mount path keeps the real name: the ref "<name>:<key>" reads <dir>/<name>/<key>, and each mount uses its own volume
    for (const [i, s] of ["slack.a", "slack-a", "Other_b"].entries()) {
      expect(out).toContain(`{ name: ${vols[i].volume}, mountPath: "/etc/tonoman-secrets/${s}", readOnly: true }`);
    }
    expect(out).toContain('{ name: TONOMAN_SECRETS_DIR, value: "/etc/tonoman-secrets" }');
  });
});

describe.skipIf(!hasHelm)("runtime chart: the link to Cloud", () => {
  const t = ["--set", "image.tag=t"];
  const api = (out: string) => out.split("---").find((d) => d.includes("kind: Deployment") && d.includes("name: t-api")) ?? "";
  it("adds nothing without cloud.url: no Cloud URL, no seal key, no enrolment", () => {
    const out = render([...t, "--set", "pools[0].cloudEnrolSecret=enrol"]);
    expect(out).not.toContain("TONOMAN_CLOUD_URL");
    expect(out).not.toContain("TONOMAN_SEAL_KEY");
    expect(out).not.toContain("cloudEnrolEnv");
  });
  it("with cloud.url: runtime-api gets the URL, the seal key from the internal Secret, and the pool's optional enrolment token named in the config file", () => {
    const out = render([...t, "--set", "cloud.url=https://cloud.example", "--set", "pools[0].cloudEnrolSecret=enrol", "--set", "internal.existingSecret=int"]);
    const a = api(out);
    expect(a).toContain('{ name: TONOMAN_CLOUD_URL, value: "https://cloud.example" }');
    expect(a).toContain("valueFrom: { secretKeyRef: { name: int, key: TONOMAN_SEAL_KEY } }");
    expect(a).toContain("valueFrom: { secretKeyRef: { name: enrol, key: TONOMAN_CLOUD_ENROL_TOKEN, optional: true } }");
    expect(out).toContain('"cloudEnrolEnv": "TONOMAN_POOL_DEFAULT_CLOUD_ENROL_TOKEN"');
  });
  it("generates a 64-hex seal key with the other internal secrets when it makes them itself", () => {
    const out = render([...t, "--set", "cloud.url=https://cloud.example"]);
    const m = out.match(/TONOMAN_SEAL_KEY: (\S+)/);
    expect(m).not.toBeNull();
    expect(Buffer.from(m![1], "base64").toString()).toMatch(/^[0-9a-f]{64}$/);
  });
  it("makes the enrolment token and the Anthropic key from a secret store, the whole entry when no property is given", () => {
    const out = render([...t, "--set", "cloud.url=https://cloud.example", "--set", "internal.existingSecret=int",
      "--set", "inference.mode=anthropic", "--set", "externalSecrets.storeRef.name=store",
      "--set", "externalSecrets.anthropic.enabled=true", "--set", "externalSecrets.anthropic.remoteKey=env/anthropic",
      "--set", "externalSecrets.cloudEnrol.enabled=true", "--set", "externalSecrets.cloudEnrol.remoteKey=env/enrol"]);
    const es = out.split("---").filter((d) => d.includes("kind: ExternalSecret"));
    const anth = es.find((d) => d.includes("name: t-anthropic")) ?? "";
    const enrol = es.find((d) => d.includes("name: t-enrol-default")) ?? "";
    expect(anth).toContain("key: env/anthropic");
    expect(anth).not.toContain("property:");
    expect(enrol).toContain("key: env/enrol");
    expect(api(out)).toContain("valueFrom: { secretKeyRef: { name: t-anthropic, key: ANTHROPIC_API_KEY } }");
    expect(api(out)).toContain("name: t-enrol-default, key: TONOMAN_CLOUD_ENROL_TOKEN, optional: true");
  });
  it("places the pods with nodeSelector and tolerations", () => {
    const out = render([...t, "--set", "worker.nodeSelector.kubernetes\\.io/arch=arm64", "--set", "api.tolerations[0].key=workload", "--set", "api.tolerations[0].operator=Exists"]);
    expect(api(out)).toContain("tolerations:");
    expect(out.split("---").find((d) => d.includes("-worker-"))).toContain("kubernetes.io/arch: arm64");
  });
});

describe.skipIf(!hasHelm)("runtime chart: workers on a Claude login", () => {
  const sub = ["--set", "image.tag=x", "--set", "inference.mode=anthropic", "--set", "worker.inference=subscription"];

  it("gives the workers the subscription inference, and the gateway no Anthropic key when none is named", () => {
    const out = render(sub);
    expect(out).toContain('{ name: TONOMAN_INFERENCE, value: "subscription" }');
    expect(out).not.toContain("TONOMAN_ANTHROPIC_API_KEY");
  });

  it("still gives the gateway its key when one is named, and the workers follow inference.mode when no override is set", () => {
    const out = render(["--set", "image.tag=x", "--set", "inference.mode=anthropic", "--set", "inference.anthropic.apiKeySecret=key"]);
    expect(out).toContain("TONOMAN_ANTHROPIC_API_KEY");
    expect(out).toContain('{ name: TONOMAN_INFERENCE, value: "anthropic" }');
  });
});

describe.skipIf(!hasHelm)("runtime chart: the gateway serves the logins", () => {
  it("is off by default", () => {
    expect(render(["--set", "image.tag=t"])).not.toContain("TONOMAN_GATEWAY_SERVES_LOGINS");
  });

  it("sets TONOMAN_GATEWAY_SERVES_LOGINS=1 on the workers only when asked", () => {
    const out = render(["--set", "image.tag=t", "--set", "worker.gatewayServesLogins=true"]);
    const worker = out.split("---").find((d) => /kind: Deployment/.test(d) && /component: worker/.test(d)) ?? "";
    const api = out.split("---").find((d) => /kind: Deployment/.test(d) && /component: api/.test(d)) ?? "";
    expect(worker).toContain('- { name: TONOMAN_GATEWAY_SERVES_LOGINS, value: "1" }');
    expect(api).not.toContain("TONOMAN_GATEWAY_SERVES_LOGINS");
  });
});

describe.skipIf(!hasHelm)("runtime chart: the MCP servers of agents' turns", () => {
  const one = [
    "--set", "image.tag=t",
    "--set", "mcp.allowedHosts[0]=tools.example.svc.cluster.local",
    "--set", "turnMcpServers[0].agent=agent-a",
    "--set", "turnMcpServers[0].name=tools",
    "--set", "turnMcpServers[0].url=http://tools.example.svc.cluster.local:3000/mcp",
    "--set", "turnMcpServers[0].headers[0].name=Authorization",
    "--set", "turnMcpServers[0].headers[0].secret=tools-token",
    "--set", "turnMcpServers[0].headers[0].key=TOKEN",
  ];

  it("is off by default: no list in the config, no env", () => {
    const out = render(["--set", "image.tag=t"]);
    expect(out).not.toContain("turnMcpServers");
    expect(out).not.toContain("TONOMAN_TURN_MCP_");
  });

  it("puts the list in the config with the header named by variable, and the value from the Secret key on runtime-api only", () => {
    const out = render(one);
    expect(out).toContain('"turnMcpServers": [');
    expect(out).toContain('"Authorization": "TONOMAN_TURN_MCP_0_0"');
    const api = out.split("---").find((d) => /kind: Deployment/.test(d) && /component: api/.test(d)) ?? "";
    const worker = out.split("---").find((d) => /kind: Deployment/.test(d) && /component: worker/.test(d)) ?? "";
    expect(api).toContain('- name: TONOMAN_TURN_MCP_0_0\n              valueFrom: { secretKeyRef: { name: "tools-token", key: "TOKEN" } }');
    expect(worker).not.toContain("TONOMAN_TURN_MCP_");
  });

  it("a prefix goes before the Secret's value through a second variable, so the Secret holds the bare token", () => {
    const out = render([...one, "--set-string", "turnMcpServers[0].headers[0].prefix=Bearer "]);
    expect(out).toContain('- name: TONOMAN_TURN_MCP_0_0_RAW\n              valueFrom: { secretKeyRef: { name: "tools-token", key: "TOKEN" } }');
    expect(out).toContain('- { name: TONOMAN_TURN_MCP_0_0, value: "Bearer $(TONOMAN_TURN_MCP_0_0_RAW)" }');
  });

  it("only: true goes into the entry of the config; an entry without it has no only", () => {
    expect(render([...one, "--set", "turnMcpServers[0].only=true"])).toContain('"only": true');
    expect(render(one)).not.toContain('"only"');
  });
});

describe.skipIf(!hasHelm)("runtime chart: the Claude logins on a volume of their own (second-brain#628)", () => {
  const docs = (out: string) => out.split(/^---$/m);
  const worker = (out: string) => docs(out).find((d) => /kind: Deployment/.test(d) && /component: worker/.test(d)) ?? "";
  const on = ["--set", "image.tag=t", "--set", "worker.claudeLogins.persist=true", "--set", "worker.claudeLogins.storageClassName=gp2"];

  it("is off by default: no claim, no CLAUDE_CONFIG_ROOT, the default rolling update", () => {
    const out = render(["--set", "image.tag=t"]);
    expect(out).not.toContain("PersistentVolumeClaim");
    expect(out).not.toContain("CLAUDE_CONFIG_ROOT");
    expect(worker(out)).not.toContain("Recreate");
  });

  it("on: one ReadWriteOnce claim per pool worker, of the size and class given, mounted outside HOME as CLAUDE_CONFIG_ROOT; HOME stays as it was", () => {
    const out = render([...on, "--set", "worker.claudeLogins.size=1Gi"]);
    const pvc = docs(out).find((d) => /kind: PersistentVolumeClaim/.test(d)) ?? "";
    expect(pvc).toMatch(/^  name: \S+-worker-default-claude-logins$/m);
    expect(pvc).toContain("accessModes: [ReadWriteOnce]");
    expect(pvc).toContain('storage: "1Gi"');
    expect(pvc).toContain('storageClassName: "gp2"');
    const w = worker(out);
    expect(w).toContain("- { name: CLAUDE_CONFIG_ROOT, value: /var/lib/tonoman/claude-logins }");
    expect(w).toContain("- { name: claude-logins, mountPath: /var/lib/tonoman/claude-logins }");
    expect(w).toMatch(/- name: claude-logins\n\s+persistentVolumeClaim: \{ claimName: \S+-worker-default-claude-logins \}/);
    expect(w).toContain("- { name: HOME, value: /home/tonoman }");
    expect(w).toMatch(/- name: homes\n\s+emptyDir: \{\}/);
  });

  it("on, or a claimed home: the worker is replaced with Recreate (a ReadWriteOnce volume is attached to one node)", () => {
    expect(worker(render(on))).toContain("strategy: { type: Recreate }");
    expect(worker(render(["--set", "image.tag=t", "--set", "worker.homes.existingClaim=homes"]))).toContain("strategy: { type: Recreate }");
  });

  it("the worker can write the volume (runs as 1000 with fsGroup 1000), and the claim is kept when the release drops it", () => {
    const out = render([...on, "--set-string", "worker.claudeLogins.annotations.argocd\\.argoproj\\.io/sync-options=Delete=false"]);
    expect(worker(out)).toContain("securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }");
    const pvc = docs(out).find((d) => /kind: PersistentVolumeClaim/.test(d)) ?? "";
    expect(pvc).toContain("helm.sh/resource-policy: keep");
    expect(pvc).toContain("argocd.argoproj.io/sync-options: Delete=false");
  });

  it("refuses more than one worker replica on such a claim", () => {
    expect(() => render([...on, "--set", "pools[0].replicas=2"])).toThrow(/runs as one replica/);
    expect(() => render([...on, "--set", "worker.replicas=2"])).toThrow(/runs as one replica/);
  });
});
