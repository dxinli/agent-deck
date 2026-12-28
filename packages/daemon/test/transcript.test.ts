// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { parseJsonl } from "../src/transcript.ts";


describe("parseJsonl", () => {
  it("parses each line, skips blank and unparsable lines, and a last line without newline", { tags: ["regression"] }, async () => {
    expect(await parseJsonl(Buffer.from('{"a":1}\n\nnot json\n{"b":2}'))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("reads CRLF lines, a cut last line only when it ends at `end`, and a very long line", { tags: ["regression"] }, async () => {
    expect(await parseJsonl(Buffer.from('{"a":1}\r\n{"b":2}\r\n'))).toEqual([{ a: 1 }, { b: 2 }]);
    const long = "x".repeat(3_000_000);
    expect(await parseJsonl(Buffer.from(`{"long":"${long}"}\n{"cut":`), 3_000_012)).toEqual([{ long }]);
    expect(await parseJsonl(Buffer.from('{"a":1}\n{"cut":'))).toEqual([{ a: 1 }]);
  });

  it("stops at end, and yields to the event loop between slices", { tags: ["regression"] }, async () => {
    const buf = Buffer.from(Array.from({ length: 2000 }, (_, i) => JSON.stringify({ i })).join("\n") + "\n");
    const order: string[] = [];
    setImmediate(() => order.push("immediate"));
    const parsed = await parseJsonl(buf, buf.length, 0);
    order.push("done");
    expect(parsed).toHaveLength(2000);
    expect(order).toEqual(["immediate", "done"]);
    expect(await parseJsonl(Buffer.from('{"a":1}\n{"b":2}\n'), 8)).toEqual([{ a: 1 }]);
  });
});
