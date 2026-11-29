// Checks a job's answer from the model against the request's result schema (JSON Schema 2020-12).
import Ajv2020 from "ajv/dist/2020";

export const MAX_RESULT_BYTES = 256 * 1024;

export type Checked = { ok: true; value: unknown } | { ok: false; message: string };

const ajv = new Ajv2020({ strict: false, allErrors: true });

/** Finds the JSON value in the model's text: the whole text, a code fence, or the first {...} or [...]. */
function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim();
  const tries: string[] = [t];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) tries.push(fence[1].trim());
  for (const [open, close] of [["{", "}"], ["[", "]"]] as const) {
    const a = t.indexOf(open);
    const b = t.lastIndexOf(close);
    if (a >= 0 && b > a) tries.push(t.slice(a, b + 1));
  }
  for (const s of tries) {
    try {
      return { ok: true, value: JSON.parse(s) };
    } catch {
      /* try the next */
    }
  }
  return { ok: false };
}

export function checkJobResult(text: string, schema: object): Checked {
  const parsed = parseJson(text);
  if (!parsed.ok) return { ok: false, message: "The model's answer is not JSON." };
  if (Buffer.byteLength(JSON.stringify(parsed.value)) > MAX_RESULT_BYTES) return { ok: false, message: "The result is larger than 256 KiB." };
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    return { ok: false, message: `The result schema cannot be used: ${(e as Error).message}` };
  }
  if (validate(parsed.value)) return { ok: true, value: parsed.value };
  const why = (validate.errors ?? []).slice(0, 5).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
  return { ok: false, message: `The answer does not match the result schema: ${why}` };
}
