import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Conversation } from "../src/Conversation.tsx";

function render(text: string, technical = false) {
  const message = { id: "test", role: "assistant" as const, text };
  return renderToStaticMarkup(
    <Conversation
      thread={{
        revision: 1,
        status: "idle",
        setup: { model: "fixture", tools: [] },
        entries: [message],
        raw: {
          items: [
            {
              id: "test",
              isGenerated: true,
              providerApiName: "fixture",
              providerApiData: message,
            },
          ],
          queue: [],
        },
      }}
      showTools={false}
      technical={technical}
    />,
  );
}

test("assistant pipe tables have column headers, inline formatting and escaped pipes", () => {
  const html = render(`| Thread | Apparent objective |
|---|---|
| **Release notes** | Compare A \\| B |

Capability | Result
:--- | ---:
**Discovery** | ✅ Passed`);
  assert.equal(html.match(/<table>/g)?.length, 2);
  assert.equal(html.match(/scope="col"/g)?.length, 4);
  assert.match(html, /<strong>Release notes<\/strong>/);
  assert.match(html, /Compare A \| B/);
  assert.match(html, /text-align:right">✅ Passed/);
});

test("fenced tables and raw messages stay literal, and assistant HTML stays disabled", () => {
  const text = "| A | B |\n|---|---|\n| 1 | 2 |";
  const html = render(
    ["```text", text, "```", "", '<img src="x" onerror="alert(1)">'].join("\n"),
  );
  assert.doesNotMatch(html, /<table|<img/);
  assert.ok(html.includes(text));
  const raw = render(text, true);
  assert.doesNotMatch(raw, /<table/);
  assert.ok(raw.includes("|---|---|"));
});
