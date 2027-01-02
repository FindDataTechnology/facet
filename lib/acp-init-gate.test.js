import test from "node:test";
import assert from "node:assert/strict";
import { createAcpInitGate } from "./acp-init-gate.js";

test("limit=1 时同一 harness 一次只放一个 initialize，release 后按序交接给下一个", async () => {
  const gate = createAcpInitGate();
  const order = [];
  const release1 = await gate.acquire("doubao", 1);
  order.push("first");
  const second = gate.acquire("doubao", 1).then((rel) => { order.push("second"); return rel; });
  const third = gate.acquire("doubao", 1).then((rel) => { order.push("third"); return rel; });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["first"], "第一个没放行前，后面两个都得等着");
  assert.deepEqual(gate.snapshot().doubao, { active: 1, waiting: 2 });
  release1();
  const release2 = await second;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["first", "second"], "放行一个只交接一个，不能同时放两个");
  assert.deepEqual(gate.snapshot().doubao, { active: 1, waiting: 1 });
  release2();
  const release3 = await third;
  assert.deepEqual(order, ["first", "second", "third"]);
  release3();
  assert.deepEqual(gate.snapshot().doubao, { active: 0, waiting: 0 });
});

test("release 幂等：重复调用不会把名额多放出去", async () => {
  const gate = createAcpInitGate();
  const release = await gate.acquire("doubao", 1);
  release();
  release();
  release();
  assert.deepEqual(gate.snapshot().doubao, { active: 0, waiting: 0 });
  const again = await gate.acquire("doubao", 1);
  assert.equal(gate.snapshot().doubao.active, 1);
  again();
});

test("limit=null/0 直通（没画像的 harness 不加闸），不同 harness 的闸互不影响", async () => {
  const gate = createAcpInitGate();
  const noop = await gate.acquire("claude", null);
  assert.equal(typeof noop, "function");
  noop();
  assert.deepEqual(gate.snapshot(), {}, "不加闸的 harness 不该建 lane");

  const r1 = await gate.acquire("doubao", 1);
  const claude1 = await gate.acquire("claude", 2);
  const claude2 = await gate.acquire("claude", 2);
  assert.equal(gate.snapshot().doubao.active, 1);
  assert.equal(gate.snapshot().claude.active, 2);
  r1(); claude1(); claude2();
});

test("不 await 第一个 acquire 的情况下，limit 大于 1 的闸放行到上限为止", async () => {
  const gate = createAcpInitGate();
  const releases = await Promise.all([gate.acquire("x", 2), gate.acquire("x", 2)]);
  assert.equal(gate.snapshot().x.active, 2);
  let thirdDone = false;
  const third = gate.acquire("x", 2).then((rel) => { thirdDone = true; return rel; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(thirdDone, false);
  releases[0]();
  const rel3 = await third;
  rel3(); releases[1]();
  assert.equal(gate.snapshot().x.active, 0);
});
