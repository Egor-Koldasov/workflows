import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selection,
  compare,
  difference,
  highlight,
  ratio,
} from "../src/cacheDiff.ts";
const first = { role: "developer", content: "You are a personal assistant." };
const text = (value: string) => ({
  role: "user",
  content: [{ type: "input_text", text: value }],
});
test("changing a nested value breaks the prefix, even with equal later items", () => {
  const last = { type: "function_call_output", output: "result" };
  const d = compare(
    { input: [first, text("A🌕 B"), last] },
    { input: [first, text("A🌕 C"), last] },
  );
  assert.equal(d.prefix, 1);
  assert.equal(d.path, "input[1].content[0].text · character 4");
  assert.ok(d.rows[2].equal);
  assert.deepEqual(highlight("A🌕 B", "A🌕 C"), { start: 4, end: 0 });
  assert.deepEqual(highlight("a🌕b", "a🌖b"), { start: 1, end: 1 });
  const long = "X".repeat(150000);
  assert.deepEqual(highlight(long + "before! ", long + "after! "), {
    start: 150000,
    end: 2,
  });
});
test("append, shorter, identical and settings-only requests remain distinct", () => {
  const a = { input: [first], model: "one" },
    b = { input: [first, text("hello")], model: "one" };
  assert.equal(compare(a, b).state, "Appended input");
  assert.equal(compare(b, a).state, "Shorter input");
  assert.equal(compare(a, b).prefix, 1);
  const settings = compare(a, { ...a, model: "two" });
  assert.equal(settings.state, "Identical input");
  assert.equal(settings.settings.equal, false);
  assert.equal(
    difference(settings.settings.left, settings.settings.right, "request"),
    "request.model · character 1",
  );
  assert.equal(compare(a, a).settings.equal, true);
  assert.equal(
    compare({ input: [{ a: 1, b: 2 }] }, { input: [{ b: 2, a: 1 }] }).prefix,
    0,
  );
});
test("provider zero is distinct from unavailable or inconsistent counts", () => {
  assert.equal(ratio({ input: 2048, cached: 0 }), 0);
  assert.equal(ratio({ input: 2048, cached: 1024 }), 50);
  assert.equal(ratio({ input: 2048, cached: null }), null);
  assert.equal(ratio({ input: null, cached: 1024 }), null);
  assert.equal(ratio({ input: 0, cached: 0 }), null);
  assert.equal(ratio({ input: 50, cached: 60 }), null);
});

test("refresh cannot silently substitute either end of a pinned comparison", () => {
  const entries = [{ id: "recent" }, { id: "older" }];
  assert.equal(selection(entries, "", "").base?.id, "older");
  assert.equal(selection(entries, "older", "").needsOlder, true);
  assert.equal(selection(entries, "recent", "gone").base, undefined);
  assert.equal(selection(entries, "gone", "older").current, undefined);
  assert.equal(selection(entries, "gone", "older").missing, true);
  assert.equal(
    selection([...entries, { id: "gone" }], "gone", "older").base?.id,
    "older",
  );
});
