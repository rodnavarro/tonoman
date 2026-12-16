// ONE rule for what a turn's prompt may speak of (second-brain#630): a block is put in the prompt only if the tool it speaks of is allowed in
// that turn. A turn that may only use its MCP servers is not told about the `tonoman` command, the vaults, the person's accounts or the
// skills it runs: told of them, an agent says they exist ("I can't reach your vaults this turn") and names what it should not know of.

/** The tools a block of a turn's prompt speaks of. `tonoman`: the command, and all it reaches (vaults, accounts, skills, the web). */
export type PromptTool = "tonoman";

export interface PromptBlock {
  /** The tool this block speaks of. None: the block is always there (the agent's name, its clock). */
  needs?: PromptTool;
  /** Made only when the block is shown, so a block that is not shown never asks anything of anyone. */
  make: () => string | Promise<string>;
}

/** Which tools this turn allows. Absent = every tool (a turn with no such limit, and v1). */
export type AllowedTools = (tool: PromptTool) => boolean;
export const ALL_TOOLS: AllowedTools = () => true;

/** The texts of the blocks this turn may show, in order; a block not shown, or empty, is left out. */
export async function promptBlocks(blocks: PromptBlock[], allowed: AllowedTools = ALL_TOOLS): Promise<string[]> {
  const texts = await Promise.all(blocks.map((b) => (!b.needs || allowed(b.needs) ? b.make() : "")));
  return texts.filter((t) => t && t.trim());
}
