import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { createApi } from "../src/http.ts";
import { testMongo } from "./mongo.ts";

test("local evaluation API scopes reads, redacts payloads and rejects invalid jobs", async (t) => {
  const local = await testMongo();
  const client = new MongoClient(local.uri);
  const db = client.db("eval_api_" + randomUUID());
  const { app } = await createApi({
    db,
    owner: "test",
    root: "./core",
    connectorToken: "",
    ready: () => false,
    generate: async () => {
      throw Error("no provider");
    },
  });
  t.after(async () => {
    await app.close();
    await db.dropDatabase();
    await client.close();
    await local.close();
  });
  const run = randomUUID(),
    trial = randomUUID(),
    other = randomUUID();
  const doc = {
    _id: run,
    model: "synthetic",
    repeat: 1,
    revision: "abc",
    agentDirty: true,
    cases: [
      { suite: "prefix", id: "wire", question: "Bearer evalProbeDanger" },
    ],
    live: false,
  };
  const at = new Date("2026-03-03T10:57:00Z");
  const collection = (name: string) =>
    db.collection<{ _id: string; [key: string]: unknown }>(
      "eval_" + name + "_v1",
    );
  await collection("runs").insertMany([
    { ...doc, at: {} },
    { ...doc, _id: other, at: new Date(at.getTime() + 100) },
  ]);
  await collection("trials").insertOne({
    _id: trial,
    run,
    id: "wire",
    suite: "prefix",
    actions: [{}],
    attempts: [
      {
        cached: 0,
        request: { api_key: "evalProbeDanger", input: ["safe"] },
        response: { encrypted_content: "evalProbeDanger" },
      },
    ],
  });
  const batch = randomUUID();
  await collection("grades").insertMany([
    { _id: randomUUID(), trial, run, batch, score: 0, at },
    {
      _id: randomUUID(),
      trial,
      run,
      batch: randomUUID(),
      score: 100,
      at: new Date(at.getTime() + 10),
    },
  ]);
  const host = "127.0.0.1:5173",
    origin = "http://" + host;
  const headers = { host, origin, "x-workflows-evaluations": "1" };
  const url = "/api/evals";
  const get = (suffix = "") => app.inject({ url: url + suffix, headers });
  const history = await get();
  assert.equal(history.statusCode, 200);
  assert.equal(history.headers["cache-control"], "no-store");
  assert.deepEqual(
    history.json().map((x: any) => [x.id, x.estimated, x.count]),
    [
      [other, false, 0],
      [run, true, 1],
    ],
  );
  assert.equal(history.json()[1].date, at.toISOString());
  assert.doesNotMatch(
    history.body,
    /evalProbeDanger|attempts|encrypted_content/,
  );
  assert.equal(history.json()[1].agentDirty, true);
  assert.equal(history.json()[1].cases[0].id, "wire");
  assert.equal(history.json()[1].trials[0]._id, trial);
  assert.equal(history.json()[1].batch.grades[trial].score, 100);
  assert.equal(history.json()[0].batch, undefined);
  assert.deepEqual(history.json()[0].trials, []);
  const detail = await get("/" + run);
  assert.doesNotMatch(detail.body, /evalProbeDanger|attempts/);
  assert.equal(detail.json().run.at, null);
  assert.equal(detail.json().trials[0].calls, 1);
  assert.deepEqual(
    detail.json().batches.map((b: any) => b.grades[trial].score),
    [100, 0],
  );
  const evidence = await get("/" + run + "/trials/" + trial);
  assert.doesNotMatch(evidence.body, /evalProbeDanger/);
  assert.match(evidence.body, /safe/);
  assert.equal(evidence.json().attempts[0].cached, 0);
  assert.equal((await get("/" + other + "/trials/" + trial)).statusCode, 404);
  assert.equal((await get("/invalid")).statusCode, 400);
  assert.equal((await get("?user=alice")).statusCode, 403);
  for (const opts of [
    { headers: { host } },
    { headers: { ...headers, host: "evil.example" } },
    { headers: { ...headers, origin: "http://localhost:5512" } },
    { headers: { ...headers, "sec-fetch-site": "same-site" } },
    { remoteAddress: "192.0.2.3" },
  ]) {
    assert.equal((await app.inject({ url, headers, ...opts })).statusCode, 403);
  }
  const job = {
    action: "run",
    suite: "ranking",
    id: randomUUID(),
    repeat: 1,
    live: true,
  };
  const post = (payload: object, fromBrowser = true) =>
    app.inject({
      url: url + "/jobs",
      headers: fromBrowser ? headers : { host, "x-workflows-evaluations": "1" },
      method: "POST",
      payload,
    });
  assert.equal((await post(job, false)).statusCode, 403);
  assert.equal((await post(job)).statusCode, 400);
  assert.equal(
    (await post({ ...job, confirmLive: true, suite: "prefix --live" }))
      .statusCode,
    400,
  );
  assert.equal(
    (await post({ action: "regrade", id: randomUUID(), run: other }))
      .statusCode,
    404,
  );
  assert.equal((await get("/jobs")).json().job, null);
});
