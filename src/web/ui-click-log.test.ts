import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyTarget, uiEventSource } from "./ui-click-log.js";

/** 가까운 조상 선택자 목록으로 closest를 흉내 낸다 */
function within(...selectors: string[]) {
  return (selector: string) => (selectors.includes(selector) ? {} : null);
}

test("classifyTarget: 가장 가까운 알려진 영역의 종류를 고르고 모르면 other", () => {
  assert.equal(classifyTarget(within(".session-item")), "session-item");
  assert.equal(classifyTarget(within(".session-filter")), "session-filter");
  assert.equal(classifyTarget(within(".search-heading")), "search-heading");
  assert.equal(classifyTarget(within(".search-match-row")), "search-match");
  assert.equal(classifyTarget(within(".feedback-btn")), "search-feedback");
  assert.equal(classifyTarget(within(".node-body")), "other");
  assert.equal(classifyTarget(within()), "other");
});

test("uiEventSource: 주소 ?source=llm이 있거나 자동 조작 브라우저면 llm, 아니면 사람", () => {
  assert.equal(uiEventSource("?source=llm", false), "llm");
  assert.equal(uiEventSource("?source=llm", undefined), "llm");
  assert.equal(uiEventSource("", true), "llm");
  assert.equal(uiEventSource("", false), null);
  assert.equal(uiEventSource("", undefined), null);
  // llm이 아닌 값은 인정하지 않는다(서버도 400)
  assert.equal(uiEventSource("?source=x", false), null);
  assert.equal(uiEventSource("?q=llm", false), null);
});
