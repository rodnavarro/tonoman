// A Skill filing into a brain (BRAIN-SKILL-TARGET): the meeting recap's page and transcript, in the
// brain the run is pointed at, as one commit with its log line.
//
// Naming is the recap's own (`pathsFor`), so a page lands where it would have in the second brain; the
// only difference is that "is this name taken, and by which recording?" is asked of the brain's pushed
// state rather than of a checkout on disk.

import * as recap from "../worker/recap";
import type { CalEvent } from "../worker/calendar";
import { recordingKey } from "../worker/recordingkey";
import type { BrainRef, BrainStore, FilesResult } from "./store";

export interface RecapFiling {
  rec: recap.Recording;
  recap: recap.Recap;
  transcript: string;
  journal?: recap.Journal;
  candidates?: CalEvent[];
  by?: string[];
  timezone?: string;
  owner?: string;
}

/** PURE: the files of one recap: its page and its transcript, where `pathsFor` names them. The one place that builds them: the v1 brain store and the v2 vault commit both use it. */
export function recapFilesFor(f: RecapFiling, disambiguator?: string): { page: string; folder: string; route: string; transcriptPath: string; files: { path: string; content: string }[] } {
  const route = recap.resolveRoute(f.journal, f.recap.route);
  const where = recap.pathsFor(f.journal, f.rec, route, recap.recapSlugHint(f.recap), disambiguator, f.recap.meeting);
  const page = recap.overviewMarkdown(f.rec, { ...f.recap, route }, where.folder, f.candidates ?? [], f.by ?? [], f.timezone ?? "UTC", f.owner);
  const transcript = `# Transcript — ${f.rec.title}\n\nTranscribed by ${recap.transcribedBy(f.by ?? [])} from the Plaud recording.\n\n---\n\n${f.transcript}\n`;
  const transcriptPath = `${where.folder}/Transcript.md`;
  return { page: where.page, folder: where.folder, route, transcriptPath, files: [{ path: where.page, content: page }, { path: transcriptPath, content: transcript }] };
}

/**
 * What to write for a recap, given what the vault holds now (`read` answers a file's text, or undefined when it is not there). The name is free, or already this recording's; when another
 * recording holds it, this one files beside it under its own recording key. `unchanged` is true when both files are already there with these exact bytes (a recording that is filed again).
 */
export async function planRecapFiling(f: RecapFiling, read: (path: string) => Promise<string | undefined>): Promise<ReturnType<typeof recapFilesFor> & { unchanged: boolean }> {
  let built = recapFilesFor(f);
  const held = await read(built.page);
  if (held !== undefined && !recap.isSameRecording(recap.identityOf(held), f.rec)) built = recapFilesFor(f, recordingKey(f.rec.id).slice(0, 8));
  let unchanged = true;
  for (const file of built.files) if ((await read(file.path)) !== file.content) unchanged = false;
  return { ...built, unchanged };
}

export async function publishRecapToBrain(
  store: Pick<BrainStore, "writeFiles">,
  target: { brain: BrainRef; who: string; authorize: () => Promise<boolean>; agentGuid?: string },
  f: RecapFiling,
): Promise<{ result: FilesResult; page: string; transcript: string; route: string }> {
  const route = recap.resolveRoute(f.journal, f.recap.route);
  // Whether a name is free is asked INSIDE the store's serialized push, on the pushed tip, every
  // attempt: two recordings of the same minute filed at once must not both take one name. The one
  // that finds it held by another recording files beside it, under its own recording key.
  const mine = (existing: string) => recap.isSameRecording(recap.identityOf(existing), f.rec);
  const file = async (disambiguator?: string) => {
    const built = recapFilesFor(f, disambiguator);
    const where = built;
    const result = await store.writeFiles({
      brain: target.brain,
      files: built.files,
      claim: { path: where.page, mine },
      note: `Meeting recap: ${f.rec.title} (${f.rec.stamp})`,
      who: target.who,
      authorize: target.authorize,
      // A restart finishes this against what the RUN may reach (the agent's grants and the person's),
      // and tells the person it was for.
      notify: target.agentGuid ? { agentGuid: target.agentGuid, slackUserId: target.who, unattended: true } : undefined,
    });
    return { result, page: where.page, transcript: built.transcriptPath, route };
  };
  const first = await file();
  if (first.result.ok || first.result.reason !== "taken") return first;
  return file(recordingKey(f.rec.id).slice(0, 8));
}

/** PURE: a path a Skill may file a page at — inside the brain, a Markdown page, nothing clever. */
export function pagePathTrouble(p: string): string | undefined {
  if (typeof p !== "string" || !p || p.length > 240) return "a page needs a path of reasonable length";
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return "a page's path is inside the brain, not from the root of anything";
  const parts = p.split("/");
  if (parts.some((x) => !x || x === "." || x === ".." || x.startsWith(".git"))) return "a page's path has no empty, dotted or git parts";
  if (/[\\\u0000-\u001f]/.test(p)) return "a page's path has no backslashes or control characters";
  if (!/\.md$/i.test(p)) return "a page is a Markdown file";
  return undefined;
}

/** A Skill filing ONE page it wrote, at a path it names (SKILL-FILES-A-PAGE). */
export async function publishPageToBrain(
  store: Pick<BrainStore, "writeFiles">,
  target: { brain: BrainRef; who: string; authorize: () => Promise<boolean>; agentGuid?: string },
  page: { path: string; content: string; note?: string },
): Promise<FilesResult> {
  return store.writeFiles({
    brain: target.brain,
    files: [{ path: page.path, content: page.content }],
    note: (page.note ?? `A page: ${page.path}`).slice(0, 200),
    who: target.who,
    authorize: target.authorize,
    notify: target.agentGuid ? { agentGuid: target.agentGuid, slackUserId: target.who, unattended: true } : undefined,
  });
}
