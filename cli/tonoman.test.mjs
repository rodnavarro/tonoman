// node --test cli/  — the pure parts of the tonoman command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { docsIndex, docsScore, researchCall } from "./tonoman.mjs";

const llms = `# Tonoman

## Pages

- [Home](https://tonoman.com/index.md): the home page.

## Docs

- [Agent](https://tonoman.com/docs/agent.md): a named AI worker in one tenant.
- [Context vault](https://tonoman.com/docs/brain.md): a body of knowledge in its own git repo.

## Guides

- [Connect ChatGPT or Claude to Tonoman](https://tonoman.com/docs/guides/connect-your-ai.md)

## Privacy and terms

- [Privacy policy](https://tonoman.com/privacy.md): what Tonoman keeps.
`;

test("CLI-EXPLAIN: the index lists the docs and guides, not the other pages", () => {
  const d = docsIndex(llms);
  assert.deepEqual(d.map((x) => x.url), ["https://tonoman.com/docs/agent.md", "https://tonoman.com/docs/brain.md", "https://tonoman.com/docs/guides/connect-your-ai.md"]);
  assert.equal(d[1].gist, "a body of knowledge in its own git repo.");
  assert.equal(d[2].gist, "");
});

test("CLI-EXPLAIN: a page that names the words asked ranks first, its title most", () => {
  const words = ["github", "repo"];
  const brain = docsScore(words, "Context vault", "kept in a private github repo; the repo has history");
  const agent = docsScore(words, "Agent", "a named AI worker");
  assert.ok(brain > agent);
  assert.equal(agent, 0);
  assert.ok(docsScore(["agent"], "Agent", "") >= 10);
});

test("RESEARCH-CLI: a request starts research with the agent when one is named; status reads a job; an incomplete command says what is missing", () => {
  assert.deepEqual(researchCall(["a", "slide", "on", "the", "value", "signal"], undefined), { tool: "research", args: { request: "a slide on the value signal" } });
  assert.deepEqual(researchCall(["open-source tools"], "Mia"), { tool: "research", args: { request: "open-source tools", agent: "Mia" } });
  assert.deepEqual(researchCall(["status", "job-1"]), { tool: "research_status", args: { job: "job-1" } });
  assert.match(researchCall(["status"]).error, /job id/);
  assert.match(researchCall([]).error, /what to research/);
});
