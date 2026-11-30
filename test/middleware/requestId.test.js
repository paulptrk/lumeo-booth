// no db needed. runs the middleware on a tiny express app.

import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { requestId } from "../../src/middleware/requestId.js";

async function serve(t) {
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(JSON.parse(line)));
  const app = express();
  app.use(requestId);
  app.get("/ping", (req, res) => res.json({ id: req.id }));
  app.get("/health/live", (req, res) => res.json({}));
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://localhost:${server.address().port}`;
  return { lines, get: (path, headers) => fetch(url + path, { headers }) };
}

test("an id the caller sends is kept, returned and logged", async (t) => {
  const { lines, get } = await serve(t);
  const res = await get("/ping?secret=1", { "X-Request-Id": "demo-1" });
  assert.equal(res.headers.get("X-Request-Id"), "demo-1");
  assert.equal((await res.json()).id, "demo-1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].requestId, "demo-1");
  assert.equal(lines[0].path, "/ping");
  assert.equal(lines[0].status, 200);
});

test("a missing or unsafe id is replaced with a new one", async (t) => {
  const { get } = await serve(t);
  for (const sent of [undefined, "has spaces", "a".repeat(65), "x\ty"]) {
    const res = await get("/ping", sent === undefined ? {} : { "X-Request-Id": sent });
    const id = res.headers.get("X-Request-Id");
    assert.match(id, /^[\w.-]{1,64}$/);
    assert.notEqual(id, sent);
  }
});

test("health probes get an id but are not logged", async (t) => {
  const { lines, get } = await serve(t);
  const res = await get("/health/live");
  assert.ok(res.headers.get("X-Request-Id"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lines.length, 0);
});
