import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyTarget,
  uiEventSource,
  type ClickableLike,
} from "./ui-click-log.js";

/** 클래스 목록과 부모로 DOM 한 칸을 흉내 낸다 */
function el(classes: string[], parentElement: ClickableLike | null = null) {
  return {
    matches: (selector: string) => classes.some((c) => selector === `.${c}`),
    parentElement,
  } satisfies ClickableLike;
}

test("classifyTarget: 알려진 영역의 종류를 고르고 모르면 other", () => {
  assert.equal(classifyTarget(el(["session-item"])), "session-item");
  assert.equal(classifyTarget(el(["session-filter"])), "session-filter");
  assert.equal(classifyTarget(el(["search-heading"])), "search-heading");
  assert.equal(classifyTarget(el(["search-match-row"])), "search-match");
  assert.equal(classifyTarget(el(["feedback-btn"])), "search-feedback");
  assert.equal(classifyTarget(el(["node-body"])), "other");
  assert.equal(classifyTarget(null), "other");
});

test("classifyTarget: 일치 줄 안의 이게 답 버튼은 search-feedback, 일치 줄 글은 search-match", () => {
  // 실제 구조: div.search-match-row 안에 일치 줄(button)과 이게 답 버튼이 나란히 있다
  const row = el(["search-match-row"]);
  const answerButton = el(["feedback-btn"], row);
  const matchLine = el(["search-match-line"], row);
  const matchText = el([], matchLine);
  assert.equal(classifyTarget(answerButton), "search-feedback");
  assert.equal(classifyTarget(matchLine), "search-match");
  assert.equal(classifyTarget(matchText), "search-match");
  // 버튼 안의 글자 요소를 눌러도 버튼이 가장 가깝다
  assert.equal(classifyTarget(el([], answerButton)), "search-feedback");
});

test("classifyTarget: 세션 항목 안은 session-item, 그 밖 영역 안의 모르는 요소는 가장 가까운 영역", () => {
  const item = el(["session-item"]);
  assert.equal(classifyTarget(el(["session-title"], item)), "session-item");
  const heading = el(["search-heading"]);
  assert.equal(classifyTarget(el(["search-count"], heading)), "search-heading");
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
