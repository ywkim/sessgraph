import assert from "node:assert/strict";
import { test } from "node:test";

import { createInflightSearch, INFLIGHT_REUSE_MS } from "./inflight-search.js";

function setup() {
  const clock = { t: 0, live: true };
  const inflight = createInflightSearch(() => clock.t);
  const settle = inflight.start("k", () => clock.live);
  return { clock, inflight, settle };
}

test("도는 중인 같은 검색만 있다고 답한다", () => {
  const { inflight } = setup();
  assert.equal(inflight.has("k"), true);
  assert.equal(inflight.has("other"), false);
});

test("응답이나 오류를 받은 뒤, 창이 가려진 뒤에는 새로 보낸다", () => {
  const done = setup();
  done.settle();
  assert.equal(done.inflight.has("k"), false);
  const hidden = setup();
  hidden.inflight.forget();
  assert.equal(hidden.inflight.has("k"), false);
});

test("화면이 그 응답을 버리게 됐으면 새로 보낸다", () => {
  const { clock, inflight } = setup();
  clock.live = false;
  assert.equal(inflight.has("k"), false);
});

test("오래 걸린 요청은 다시 보낸다", () => {
  const { clock, inflight } = setup();
  clock.t = INFLIGHT_REUSE_MS - 1;
  assert.equal(inflight.has("k"), true);
  clock.t = INFLIGHT_REUSE_MS;
  assert.equal(inflight.has("k"), false);
});

test("앞 요청의 마무리는 뒤 요청을 지우지 않는다", () => {
  const { inflight, settle } = setup();
  inflight.start("k2", () => true);
  settle();
  assert.equal(inflight.has("k2"), true);
});
