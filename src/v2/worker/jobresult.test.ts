import { describe, it, expect } from "vitest";
import { checkJobResult } from "./jobresult";

const schema = { type: "object", properties: { category: { type: "string" }, n: { type: "integer" } }, required: ["category"], additionalProperties: false };

describe("checkJobResult", () => {
  it("accepts JSON that matches the schema", () => {
    expect(checkJobResult('{"category":"rent","n":2}', schema)).toEqual({ ok: true, value: { category: "rent", n: 2 } });
  });
  it("takes JSON out of a code fence and from around some words", () => {
    expect(checkJobResult('```json\n{"category":"rent"}\n```', schema)).toMatchObject({ ok: true });
    expect(checkJobResult('Here it is: {"category":"rent"} Done.', schema)).toMatchObject({ ok: true });
  });
  it("accepts an array result when the schema says array", () => {
    expect(checkJobResult('[{"a":1}]', { type: "array", items: { type: "object" } })).toEqual({ ok: true, value: [{ a: 1 }] });
  });
  it("fails text that is not JSON", () => {
    const r = checkJobResult("I cannot do that.", schema);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toMatch(/not JSON/i);
  });
  it("fails JSON that does not match, and says where", () => {
    const r = checkJobResult('{"category":5}', schema);
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain("/category");
  });
  it("fails a result that is too large", () => {
    const big = JSON.stringify({ category: "x".repeat(300 * 1024) });
    expect(checkJobResult(big, schema)).toMatchObject({ ok: false });
  });
});
