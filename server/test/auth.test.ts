import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Authorization } from "../src/auth.ts";
import { user } from "../../core/src/tools.ts";

const now = 1_800_000_000_000;
const jwt = (seconds: number) =>
  "fake." +
  Buffer.from(JSON.stringify({ exp: now / 1000 + seconds })).toString(
    "base64url",
  ) +
  ".signature";
function setup(
  t: TestContext,
  transport: typeof fetch,
  access = jwt(-2),
  credentials = true,
) {
  const path = mkdtempSync(join(tmpdir(), "workflows-auth-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, ".env");
  const source =
    '# private\r\nOTHER="unchanged # yes"\r\nACCESS_TOKEN = "' +
    access +
    '" # keep\r\n' +
    (credentials
      ? "CLIENT_ID=client\r\nREFRESH_TOKEN=fixture-refresh\r\n"
      : "");
  writeFileSync(file, source);
  const env = parseEnv(source);
  let clock = now;
  const auth = new Authorization(file, env, transport, () => clock);
  return { auth, file, path, env, advance: (s: number) => (clock += 1000 * s) };
}
const input = () => ({
  prompt: [user("Synthetic input")],
  purpose: "answer" as const,
  tools: [],
  signal: AbortSignal.timeout(3000),
});
const success = () =>
  new Response(
    'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"done"}\n\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  );
const issue = (token = jwt(3600)) =>
  Response.json({ access_token: token, refresh_token: "rotated-value" });
const denied = (status: number) =>
  Response.json({ error: { message: "denied", type: "auth" } }, { status });
test("startup, simultaneous wake and summary share one grant, preserve settings and use new credentials", async (t) => {
  let grants = 0,
    requests = 0;
  const { auth, file, path, env } = setup(t, async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      grants++;
      assert.equal(
        String(url),
        "https://auth.openai.com/api/accounts/oauth/token",
      );
      assert.equal(init?.redirect, "error");
      assert.deepEqual(Object.fromEntries(init?.body as URLSearchParams), {
        client_id: "client",
        refresh_token: "fixture-refresh",
        resource: "https://api.openai.com/v1",
        grant_type: "refresh_token",
      });
      await new Promise((r) => setTimeout(r, 10));
      writeFileSync(file, readFileSync(file, "utf8") + "NEW=true\r\n");
      return issue();
    }
    requests++;
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + jwt(3600),
    );
    return success();
  });
  await Promise.all([
    auth.prepare(),
    auth.prepare(),
    auth.generate(input()),
    auth.generate({ ...input(), purpose: "summary" }),
  ]);
  assert.equal(grants, 1);
  assert.equal(requests, 2);
  assert.equal(auth.ready(), true);
  const text = readFileSync(file, "utf8");
  assert.equal(parseEnv(text).ACCESS_TOKEN, jwt(3600));
  assert.equal(env.REFRESH_TOKEN, "rotated-value");
  assert.equal(parseEnv(text).REFRESH_TOKEN, "rotated-value");
  assert.ok(text.startsWith('# private\r\nOTHER="unchanged # yes"\r\n'));
  assert.match(text, / # keep\r\n/);
  assert.match(text, /NEW=true/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path), [".env"]);
});
test("early renewal, transient backoff, recovery and optional refresh rotation", async (t) => {
  let grants = 0;
  const { auth, advance, file } = setup(
    t,
    async () =>
      ++grants === 1 ? denied(503) : Response.json({ access_token: jwt(7200) }),
    jwt(600),
  );
  await auth.prepare();
  assert.equal(grants, 0);
  advance(555);
  await auth.prepare();
  assert.equal(grants, 1);
  assert.equal(auth.ready(), true);
  await auth.prepare();
  assert.equal(grants, 1);
  advance(60);
  await auth.prepare();
  assert.equal(grants, 2);
  assert.equal(auth.ready(), true);
  assert.equal(
    parseEnv(readFileSync(file, "utf8")).REFRESH_TOKEN,
    "fixture-refresh",
  );
});
test("invalid grant stops retrying until configuration changes, never copies OAuth error contents", async (t) => {
  let count = 0;
  const { auth, file, advance } = setup(t, async () => {
    count++;
    return Response.json(
      { error: "invalid_grant", error_description: "private-canary" },
      { status: 400 },
    );
  });
  await auth.prepare();
  advance(3600);
  await auth.prepare();
  assert.equal(count, 1);
  assert.match(auth.issue(), /sign in|reauthorize/i);
  assert.doesNotMatch(auth.issue(), /canary/);
  writeFileSync(file, "ACCESS_TOKEN=repaired");
  await auth.prepare();
  assert.equal(auth.ready(), true);
});
test("opaque access-only credentials work, missing refresh stays actionable", async (t) => {
  let count = 0;
  const { auth } = setup(
    t,
    async () => {
      count++;
      return success();
    },
    "opaque",
    false,
  );
  assert.equal((await auth.generate(input())).text, "done");
  const stale = setup(
    t,
    async () => {
      throw Error("no grant");
    },
    jwt(-1),
    false,
  );
  await stale.auth.prepare();
  assert.equal(stale.auth.ready(), false);
  assert.match(stale.auth.issue(), /CLIENT_ID.*REFRESH_TOKEN/);
  assert.equal(count, 1);
});
test("401 retries once with a new credential, 403 and errors after stream start never renew", async (t) => {
  for (const status of [401, 403, 200]) {
    let calls = 0,
      grants = 0;
    const { auth } = setup(
      t,
      async (url) => {
        if (String(url).includes("/oauth/token")) {
          grants++;
          return issue();
        }
        calls++;
        if (status === 200)
          return new Response(
            'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"partial"}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        return denied(status);
      },
      "initial",
    );
    let partial = "";
    await assert.rejects(
      auth.generate({ ...input(), delta: (d) => (partial += d) }),
    );
    assert.equal(calls, status === 401 ? 2 : 1);
    assert.equal(grants, status === 401 ? 1 : 0);
    if (status === 200) assert.equal(partial, "partial");
  }
});
test("another credential edit during refresh wins", async (t) => {
  const { auth, file } = setup(t, async () => {
    writeFileSync(file, "ACCESS_TOKEN=updated\n");
    return issue();
  });
  await auth.prepare();
  assert.equal(readFileSync(file, "utf8"), "ACCESS_TOKEN=updated\n");
  await auth.prepare();
  assert.equal(auth.ready(), true);
});

test("two late 401 responses share one rotation, with one retry per model call", async (t) => {
  let calls = 0,
    grants = 0;
  const { auth } = setup(
    t,
    async (url, init) => {
      if (String(url).endsWith("/oauth/token")) {
        grants++;
        return issue();
      }
      calls++;
      if (new Headers(init?.headers).get("authorization") === "Bearer old") {
        if (calls === 2) await new Promise((r) => setTimeout(r, 40));
        return denied(401);
      }
      return success();
    },
    "old",
  );
  const answers = await Promise.all([
    auth.generate(input()),
    auth.generate(input()),
  ]);
  assert.deepEqual(
    answers.map((x) => x.text),
    ["done", "done"],
  );
  assert.equal(grants, 1);
  assert.equal(calls, 4);
});
test("aborting one caller during shared refresh never sends its model request", async (t) => {
  let calls = 0,
    grants = 0;
  const controller = new AbortController();
  const { auth } = setup(t, async (url) => {
    if (String(url).endsWith("/oauth/token")) {
      grants++;
      await new Promise((r) => setTimeout(r, 30));
      return issue();
    }
    calls++;
    return success();
  });
  const stopped = auth.generate({ ...input(), signal: controller.signal });
  const other = auth.generate(input());
  controller.abort();
  await assert.rejects(stopped, /interrupted before dispatch/);
  assert.equal((await other).text, "done");
  assert.equal(grants, 1);
  assert.equal(calls, 1);
});
test("an ambiguous token assignment or a shell override cannot consume the grant", async (t) => {
  let attempts = 0;
  const { auth, file } = setup(t, async () => {
    attempts++;
    return issue();
  });
  writeFileSync(
    file,
    readFileSync(file, "utf8") + "REFRESH_TOKEN=fixture-refresh\n",
  );
  await auth.prepare();
  assert.equal(attempts, 0);
  const env = {
    ...parseEnv(readFileSync(file, "utf8")),
    ACCESS_TOKEN: jwt(-20),
  };
  const override = new Authorization(
    file,
    env,
    async () => {
      attempts++;
      return issue();
    },
    () => now,
  );
  await override.prepare();
  assert.equal(attempts, 0);
});
test("a successful rotation survives a temporary save failure without consuming another grant", async (t) => {
  let grants = 0,
    source = "";
  const { auth, file, env, advance } = setup(t, async () => {
    grants++;
    source = readFileSync(file, "utf8");
    rmSync(file);
    return issue();
  });
  await auth.prepare();
  assert.equal(auth.ready(), false);
  assert.match(auth.issue(), /permissions/);
  writeFileSync(file, source);
  advance(16);
  await auth.prepare();
  assert.equal(grants, 1);
  assert.equal(auth.ready(), true);
  assert.equal(env.REFRESH_TOKEN, "rotated-value");
  assert.equal(
    parseEnv(readFileSync(file, "utf8")).REFRESH_TOKEN,
    "rotated-value",
  );
});
test("truncated OAuth response backs off and recovers", async (t) => {
  let calls = 0;
  const { auth, advance } = setup(t, async () =>
    ++calls === 1 ? new Response("{") : issue(),
  );
  await auth.prepare();
  assert.match(auth.issue(), /Retrying/);
  await auth.prepare();
  assert.equal(calls, 1);
  advance(16);
  await auth.prepare();
  assert.equal(auth.ready(), true);
  assert.equal(calls, 2);
});
