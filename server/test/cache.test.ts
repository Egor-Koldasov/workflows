import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cacheTraces, summary } from "../src/cache.ts";

test("reads only explicit provider cache counts, including a real zero", () => {
  const row = {
    lastUser: JSON.stringify({ content: [{ text: "<script>" }] }),
    cursor: "1798050000000000000_id",
    status: 200,
  };
  const attempt = summary({
    ...row,
    usage: '{"input_tokens":4096,"input_tokens_details":{"cached_tokens":0}}',
  });
  assert.equal(attempt.cached, 0);
  assert.equal(attempt.time, 1798050000000);
  assert.equal(attempt.preview, "<script>");
  for (const usage of [
    "",
    "null",
    '{"input_tokens":12}',
    '{"input_tokens_details":{"cached_tokens":null}}',
  ])
    assert.equal(summary({ ...row, usage }).cached, null);
});
test("fixed scope, strict cursor and attempt, generic errors, incomplete inputs", async () => {
  const scope = "test:alice";
  const read = async (sql: string) => {
    assert.ok(sql.includes(Buffer.from(scope).toString("hex")));
    assert.ok(!sql.includes(scope));
    return '{"req":""}';
  };
  assert.deepEqual(await cacheTraces(scope, { attempt: randomUUID() }, read), {
    request: null,
  });
  for (const raw of [
    { attempt: "a' OR 1" },
    { before: "bad" },
    { sql: "DELETE" },
  ])
    await assert.rejects(
      cacheTraces(scope, raw, async () => assert.fail()),
      /invalid|unrecognized/i,
    );
  await assert.rejects(
    cacheTraces(scope, {}, async () => {
      throw Error("secret");
    }),
    /^Error: Cannot read Homelab traces$/,
  );
});
test(
  "real ClickHouse SQL, synthetic reordered chunks, gaps, previous page and owner isolation",
  { skip: process.env.TEST_CACHE_SQL !== "1" },
  async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const owner = "test:cache";
    const records: string[] = [];
    function add(i: number, kind: string, body: object, broken = false) {
      const data = JSON.stringify(body),
        event = randomUUID();
      const cut = data.indexOf("🌕") >= 0 ? data.indexOf("🌕") + 2 : 15;
      for (const offset of [cut, 0]) {
        if (offset === 0 && broken) continue;
        const attrs = {
          "workflows.attempt": ids[i],
          "workflows.user": i === 2 ? "test:other" : owner,
          "payload.json": data.slice(offset, offset === 0 ? cut : undefined),
          "payload.length": String(data.length),
          "payload.offset": String(offset),
          "event.id": event,
        };
        const map = Object.entries(attrs)
          .map(
            ([k, v]) =>
              "'" + k + "',unhex('" + Buffer.from(v).toString("hex") + "')",
          )
          .join(",");
        records.push(
          "SELECT 'workflows-api' ServiceName, 'workflows.model." +
            kind +
            "' EventName, 'trace' TraceId, toDateTime64(" +
            (1798050000 - i) +
            ",9) Timestamp, map(" +
            map +
            ") LogAttributes",
        );
      }
    }
    for (let i = 0; i < 3; i++) {
      add(i, "input", {
        input: [{ role: "user", content: [{ text: "test 🌕" }] }],
      });
      add(
        i,
        "output",
        {
          status: 200,
          body: [
            {
              type: "response.incomplete",
              response: {
                usage: {
                  input_tokens: 2048,
                  input_tokens_details: { cached_tokens: 1024 },
                },
              },
            },
          ],
        },
        i === 1,
      );
    }
    const reader = async (sql: string) =>
      execFileSync(
        new URL("../../../infra/telemetry/query.sh", import.meta.url).pathname,
        {
          input: sql.replaceAll(
            "default.otel_logs",
            "(" + records.join(" UNION ALL ") + ")",
          ),
          encoding: "utf8",
        },
      );
    const { entries } = await cacheTraces(owner, {}, reader);
    assert.deepEqual(
      entries?.map((e) => [e.id, e.cached, e.incomplete]),
      [
        [ids[0], 1024, false],
        [ids[1], null, true],
      ],
    );
    assert.equal(entries?.[0].outcome, "response.incomplete");
    assert.equal(entries?.[0].preview, "test 🌕");
    const page = await cacheTraces(
      owner,
      { before: entries?.[0].cursor },
      reader,
    );
    assert.equal(page.entries?.length, 1);
    assert.equal(
      (await cacheTraces(owner, { attempt: ids[2] }, reader)).request,
      null,
    );
  },
);
