// Which Claude session a conversation resumes (TurnDeps.claimSession / resetSession).
//
// A conversation's session id comes from its queue key (`sessionIdOf`), so any worker finds it again. When the resume finds no session on disk (the
// worker's homes are new: a new pod, an emptyDir), the turn code asks for a fresh one. That fresh session must get a NEW id (`--session-id` is one use
// per id), and the next turn must resume THAT one: before, nothing remembered it, so every later turn of the conversation tried the old id again,
// failed, and started over (a wasted attempt on every turn, and no memory between turns). The book remembers it for this worker's life; after a
// restart the first turn repairs once more, and its new id is remembered again.
export interface SessionBook {
  /** The session of a turn: the one a repair made for this key, else the key's own id (new when the queue says the conversation does not resume). */
  claim(queueKey: string, resume: boolean): { id: string; isNew: boolean };
  /** A fresh session for this key (the resume-miss repair, `!new`): a new id, remembered for the key's next turns. */
  reset(queueKey: string): { id: string; isNew: boolean };
}

/** `idOf` is `sessionIdOf` (runtime.ts): the session id of a key. */
export function createSessionBook(idOf: (key: string) => string, now: () => number = Date.now, max = 5000): SessionBook {
  const repaired = new Map<string, string>();
  return {
    claim(queueKey, resume) {
      const id = repaired.get(queueKey);
      // A conversation the queue starts afresh is a new session at its own id, whatever was repaired before.
      if (id && resume) return { id, isNew: false };
      if (!resume) repaired.delete(queueKey);
      return { id: idOf(queueKey), isNew: !resume };
    },
    reset(queueKey) {
      const id = idOf(`${queueKey}:${now()}`);
      repaired.delete(queueKey);
      repaired.set(queueKey, id);
      // Bounded: the oldest conversation's repair is forgotten first (it then repairs once more when it comes back).
      if (repaired.size > max) repaired.delete(repaired.keys().next().value as string);
      return { id, isNew: true };
    },
  };
}
