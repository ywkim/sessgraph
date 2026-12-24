import test from "node:test";
import assert from "node:assert/strict";

import {
  summarizeRaw,
  formatTime,
  escapeHtml,
  sortByRecency,
  sessionHref,
  sessionSubline,
  matchesQuery,
} from "./format.js";

test("summarizeRaw: message.content가 문자열이면 그대로 반환한다", () => {
  const raw = JSON.stringify({ message: { content: "hello" } });
  assert.equal(summarizeRaw(raw), "hello");
});

test("summarizeRaw: text 파트는 텍스트를 이어붙인다", () => {
  const raw = JSON.stringify({
    message: {
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    },
  });
  assert.equal(summarizeRaw(raw), "a b");
});

test("summarizeRaw: tool_use는 도구 이름을 보여준다", () => {
  const raw = JSON.stringify({
    message: { content: [{ type: "tool_use", name: "Bash" }] },
  });
  assert.equal(summarizeRaw(raw), "[도구 Bash]");
});

test("summarizeRaw: tool_result는 고정 문구로 표시한다", () => {
  const raw = JSON.stringify({
    message: { content: [{ type: "tool_result" }] },
  });
  assert.equal(summarizeRaw(raw), "[도구 결과]");
});

test("summarizeRaw: 모르는 파트 타입은 대괄호로 감싼다", () => {
  const raw = JSON.stringify({
    message: { content: [{ type: "unknown_thing" }] },
  });
  assert.equal(summarizeRaw(raw), "[unknown_thing]");
});

test("summarizeRaw: content가 문자열이면 300자를 넘어도 자르지 않는다", () => {
  const raw = JSON.stringify({ message: { content: "x".repeat(400) } });
  assert.equal(summarizeRaw(raw).length, 400);
});

test("summarizeRaw: text 파트를 이어붙인 결과는 전체를 반환한다", () => {
  const raw = JSON.stringify({
    message: { content: [{ type: "text", text: "x".repeat(400) }] },
  });
  assert.equal(summarizeRaw(raw).length, 400);
});

test("summarizeRaw: JSON이 아니면 원문을 전체 반환한다", () => {
  assert.equal(summarizeRaw("not json"), "not json");
});

test("summarizeRaw: message.content가 없으면 원문을 전체 반환한다", () => {
  const raw = JSON.stringify({ type: "system" });
  assert.equal(summarizeRaw(raw), raw);
});

test("formatTime: null이면 빈 문자열", () => {
  assert.equal(formatTime(null), "");
});

test("formatTime: ISO 타임스탬프를 로컬 시간대로 변환해 YYYY-MM-DD HH:MM:SS 포맷으로 표시한다", () => {
  const result = formatTime("2026-09-03T12:34:56.789Z");
  // 포맷이 맞는지 확인 (값은 시간대에 따라 다르므로 regex로만 검증)
  assert.match(result, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // 같은 입력에 대해 일관된 결과인지 확인
  assert.equal(formatTime("2026-09-03T12:34:56.789Z"), result);
});

test("escapeHtml: HTML 특수문자를 이스케이프한다", () => {
  assert.equal(
    escapeHtml(`<script>alert("x'&y")</script>`),
    "&lt;script&gt;alert(&quot;x&#39;&amp;y&quot;)&lt;/script&gt;",
  );
});

test("escapeHtml: 문자열이 아닌 값도 String()으로 변환한다", () => {
  assert.equal(escapeHtml(42), "42");
});

test("sortByRecency: 최근 순, 시각을 모르는 세션은 맨 뒤에 입력 순서로", () => {
  const out = sortByRecency([
    { id: "a", firstTimestamp: null },
    { id: "b", firstTimestamp: "2026-01-01T00:00:00Z" },
    { id: "c", firstTimestamp: "not-a-date" },
    { id: "d", firstTimestamp: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(
    out.map((s) => s.id),
    ["d", "b", "a", "c"],
  );
});

test("matchesQuery: 대소문자 무시 리터럴 비교, 정규식 문자는 그대로 취급", () => {
  assert.equal(matchesQuery("Proj/ABC.jsonl", "abc"), true);
  assert.equal(matchesQuery("proj/a.b.jsonl", "a.b"), true);
  assert.equal(matchesQuery("proj/axb.jsonl", "a.b"), false);
  assert.equal(matchesQuery("anything", ""), true);
});

test("matchesQuery: label과 title을 이은 문자열에서 제목으로도 찾는다", () => {
  assert.equal(matchesQuery("proj/a.jsonl\n결제 오류 수정", "결제"), true);
  assert.equal(matchesQuery("proj/a.jsonl\n", "결제"), false);
});

test("sessionHref: 목록에서 열 수 있는 세션만 목록 항목과 같은 주소를 준다", () => {
  const sessions = [
    { id: "a/b c", status: "unread" as const },
    { id: "bad", status: "failed" as const },
  ];
  assert.equal(sessionHref("a/b c", sessions), "#session/a%2Fb%20c");
  // 읽지 못한 세션과 목록에 없는 세션은 눌러도 열 수 없으므로 링크로 만들지 않는다
  assert.equal(sessionHref("bad", sessions), null);
  assert.equal(sessionHref("unknown", sessions), null);
});

const base = {
  label: "proj/a.jsonl",
  title: "제목",
  titleSource: "ai-title" as const,
  firstTimestamp: "2026-01-01T00:00:00Z",
  status: "unread" as const,
};

test("sessionSubline: 제목이 있으면 라벨 · 시각을 보인다", () => {
  const out = sessionSubline(base);
  assert.ok(out.startsWith("proj/a.jsonl · 2026-"));
  assert.ok(!out.includes("첫 메시지"));
});

test("sessionSubline: 제목이 없으면 라벨을 반복하지 않고, 시각이 없으면 '시각 없음'", () => {
  assert.equal(
    sessionSubline({
      ...base,
      title: null,
      titleSource: null,
      firstTimestamp: null,
    }),
    "시각 없음",
  );
});

test("sessionSubline: 첫 메시지 출처는 라벨을 붙여 제목이 아님을 드러낸다", () => {
  const out = sessionSubline({ ...base, titleSource: "first-user-message" });
  assert.ok(out.endsWith(" · 첫 메시지"));
});

test("sessionSubline: 실패한 세션은 시각 부분을 넣지 않는다", () => {
  assert.equal(
    sessionSubline({
      ...base,
      title: null,
      titleSource: null,
      firstTimestamp: null,
      status: "failed",
    }),
    "",
  );
});

test("sessionSubline: 제목 있는 실패 세션은 라벨만 보인다", () => {
  assert.equal(sessionSubline({ ...base, status: "failed" }), "proj/a.jsonl");
});
