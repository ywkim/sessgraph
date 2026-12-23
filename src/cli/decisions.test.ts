import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DECISION_ANSWERS_FILE,
  DECISION_HANDLED_FILE,
  DECISIONS_FILE,
  decisionViews,
  recordDecision,
  resolveDecision,
  revisionOf,
} from "./decisions.js";

function dirWith(questions: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-decisions-"));
  writeFileSync(path.join(dir, DECISIONS_FILE), JSON.stringify(questions));
  return dir;
}

function revOf(dir: string): string {
  const v = decisionViews(dir);
  assert.ok(v.ok);
  return v.decisions[0]!.rev;
}

const Q = [
  {
    id: "f1",
    title: "잠금 대기",
    body: "설명",
    options: [
      { value: "code", label: "코드를 고침", detail: "약 5줄" },
      { value: "hold", label: "둠", detail: "아무것도 안 함" },
    ],
  },
];

test("질문 파일이 없으면 빈 목록이다", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-decisions-"));
  assert.deepEqual(decisionViews(dir), { ok: true, decisions: [] });
});

test("떠 있는 보기를 누르면 한 줄이 남고 가장 나중 답이 보인다", () => {
  const dir = dirWith(Q);
  assert.equal(recordDecision(dir, "f1", "code", revOf(dir)).ok, true);
  assert.equal(recordDecision(dir, "f1", "hold", revOf(dir)).ok, true);
  const v = decisionViews(dir);
  assert.ok(v.ok);
  assert.equal(v.decisions[0]!.answer!.value, "hold");
  const file = path.join(dir, DECISION_ANSWERS_FILE);
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("없는 질문은 404, 없는 보기는 400이고 기록하지 않는다", () => {
  const dir = dirWith(Q);
  const a = recordDecision(dir, "p9", "code", "x");
  assert.ok(!a.ok && a.status === 404);
  const b = recordDecision(dir, "f1", "spec", revOf(dir));
  assert.ok(!b.ok && b.status === 400);
  const v = decisionViews(dir);
  assert.ok(v.ok && v.decisions[0]!.answer === null);
});

test("질문 파일 형식이 틀리면 오류를 내고 0건으로 읽지 않는다", () => {
  assert.equal(decisionViews(dirWith({ id: "f1" })).ok, false);
  assert.equal(
    decisionViews(dirWith([{ id: "f1", title: "t", options: [] }])).ok,
    false,
  );
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-decisions-"));
  writeFileSync(path.join(dir, DECISIONS_FILE), "{");
  assert.equal(decisionViews(dir).ok, false);
});

test("같은 id로 질문을 바꿔 올리면 옛 답은 새 질문에 붙지 않고 옛 지문의 기록은 거부된다", () => {
  const dir = dirWith(Q);
  const oldRev = revOf(dir);
  assert.equal(recordDecision(dir, "f1", "code", oldRev).ok, true);
  writeFileSync(
    path.join(dir, DECISIONS_FILE),
    JSON.stringify([
      {
        id: "f1",
        title: "전혀 다른 새 질문",
        body: "새 설명",
        options: Q[0]!.options,
      },
    ]),
  );
  const v = decisionViews(dir);
  assert.ok(v.ok);
  assert.equal(v.decisions[0]!.answer, null);
  assert.notEqual(v.decisions[0]!.rev, oldRev);
  const r = recordDecision(dir, "f1", "code", oldRev);
  assert.ok(!r.ok && r.status === 409);
  assert.equal(revisionOf(Q[0]! as never) === oldRev, true);
});

test("질문 id나 보기 value가 겹치면 형식 오류다", () => {
  const dup = [Q[0], { ...Q[0], title: "다른 제목" }];
  assert.equal(decisionViews(dirWith(dup)).ok, false);
  const opts = [
    {
      id: "d",
      title: "t",
      body: "설명",
      options: [
        { value: "x", label: "a", detail: "가" },
        { value: "x", label: "b", detail: "나" },
      ],
    },
  ];
  assert.equal(decisionViews(dirWith(opts)).ok, false);
});

test("설명·보기 설명이 비었거나 제목이 질문 id로 시작하면 형식 오류다", () => {
  const opt = { value: "x", label: "a", detail: "가" };
  const ok = { id: "f1", title: "잠금 대기", body: "설명", options: [opt] };
  assert.equal(decisionViews(dirWith([ok])).ok, true);
  const bad: unknown[] = [
    { ...ok, body: undefined },
    { ...ok, body: "  " },
    { ...ok, title: "f1 잠금 대기" },
    { ...ok, title: "F1: 잠금 대기" },
    { ...ok, title: " " },
    { ...ok, options: [{ ...opt, detail: undefined }] },
    { ...ok, options: [{ ...opt, detail: "" }] },
    { ...ok, options: [{ ...opt, label: " " }] },
  ];
  for (const b of bad) {
    assert.equal(decisionViews(dirWith([b])).ok, false, JSON.stringify(b));
  }
  // 오류 문구는 질문 id와 칸을 말한다
  const r = decisionViews(
    dirWith([{ ...ok, options: [{ ...opt, detail: "" }] }]),
  );
  assert.ok(!r.ok && r.error.includes("f1") && r.error.includes("detail"));
  // id를 낱말 일부로 품은 제목은 식별자로 보지 않는다
  const okTitle = { ...ok, id: "f", title: "fix 여부" };
  assert.equal(decisionViews(dirWith([okTitle])).ok, true);
});

test("처리하면 질문이 내려가고 답·답한 시각·처리 시각이 한 줄 남는다", () => {
  const second = { ...Q[0]!, id: "f2", title: "두 번째 질문" };
  const dir = dirWith([Q[0], second]);
  assert.equal(recordDecision(dir, "f1", "code", revOf(dir)).ok, true);
  const rec = readFileSync(path.join(dir, DECISION_ANSWERS_FILE), "utf8");
  const answeredAt = (JSON.parse(rec.trim()) as { at: string }).at;

  const r = resolveDecision(dir, "f1", new Date("2030-01-01T00:00:00.000Z"));
  assert.deepEqual(r, {
    ok: true,
    at: "2030-01-01T00:00:00.000Z",
    value: "code",
    answeredAt,
  });
  const v = decisionViews(dir);
  assert.ok(v.ok);
  assert.deepEqual(
    v.decisions.map((d) => d.id),
    ["f2"],
  );
  const file = path.join(dir, DECISION_HANDLED_FILE);
  const line = JSON.parse(readFileSync(file, "utf8").trim()) as unknown;
  assert.deepEqual(line, {
    at: "2030-01-01T00:00:00.000Z",
    id: "f1",
    rev: revisionOf(Q[0]!),
    value: "code",
    answeredAt,
  });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(dir, DECISIONS_FILE)).mode & 0o777, 0o600);
});

test("같은 질문을 두 번 내리면 두 번째는 실패하고 처리 줄은 하나, 답 파일은 그대로다", () => {
  const dir = dirWith(Q);
  assert.equal(recordDecision(dir, "f1", "code", revOf(dir)).ok, true);
  const answers = path.join(dir, DECISION_ANSWERS_FILE);
  const before = readFileSync(answers, "utf8");
  assert.equal(resolveDecision(dir, "f1").ok, true);
  assert.equal(resolveDecision(dir, "f1").ok, false);
  const handled = readFileSync(path.join(dir, DECISION_HANDLED_FILE), "utf8");
  assert.equal(handled.trim().split("\n").length, 1);
  // 처리 줄은 답 파일에 섞이지 않아 답으로 읽히지 않는다
  assert.equal(readFileSync(answers, "utf8"), before);
});

test("질문 파일을 못 내리면 처리 줄은 남고 오류 문구가 그 사실을 말하며 질문은 그대로다", () => {
  const dir = dirWith(Q);
  // 임시 파일 자리를 디렉터리로 막아 질문 파일 쓰기를 실패시킨다
  mkdirSync(path.join(dir, `${DECISIONS_FILE}.tmp`));
  const r = resolveDecision(dir, "f1");
  assert.ok(!r.ok && r.error.includes("처리 기록은 남았지만"));
  const handled = readFileSync(path.join(dir, DECISION_HANDLED_FILE), "utf8");
  assert.equal(handled.trim().split("\n").length, 1);
  assert.equal(decisionViews(dir).ok, true);
  const v = decisionViews(dir);
  assert.ok(v.ok && v.decisions.length === 1);
});

test("답 파일이 있는데 읽지 못하면 아무것도 기록하지 않고 멈춘다", () => {
  const dir = dirWith(Q);
  // 파일 자리를 디렉터리로 만들어 ENOENT가 아닌 읽기 오류를 낸다
  mkdirSync(path.join(dir, DECISION_ANSWERS_FILE));
  const r = resolveDecision(dir, "f1");
  assert.ok(!r.ok && r.error.includes("답 파일을 읽지 못했습니다"));
  assert.throws(() => readFileSync(path.join(dir, DECISION_HANDLED_FILE)));
  const v = decisionViews(dir);
  assert.ok(v.ok && v.decisions.length === 1);
});

test("질문 파일 형식이 틀리면 처리하지 않고, 옛 rev의 답만 있으면 답 없음으로 기록한다", () => {
  const bad = dirWith({ not: "array" });
  assert.equal(resolveDecision(bad, "f1").ok, false);
  assert.throws(() => readFileSync(path.join(bad, DECISION_HANDLED_FILE)));

  const dir = dirWith(Q);
  assert.equal(recordDecision(dir, "f1", "code", revOf(dir)).ok, true);
  // 같은 id로 내용을 바꿔 올리면 옛 답은 새 질문의 답이 아니다
  writeFileSync(
    path.join(dir, DECISIONS_FILE),
    JSON.stringify([{ ...Q[0], body: "바뀐 설명" }]),
  );
  const r = resolveDecision(dir, "f1");
  assert.ok(r.ok && r.value === null && r.answeredAt === null);
});

test("답이 없는 질문을 내리면 value·answeredAt이 null이고, 없는 질문은 기록하지 않는다", () => {
  const dir = dirWith(Q);
  const none = resolveDecision(dir, "p9");
  assert.ok(!none.ok);
  assert.throws(() => readFileSync(path.join(dir, DECISION_HANDLED_FILE)));
  const r = resolveDecision(dir, "f1");
  assert.ok(r.ok && r.value === null && r.answeredAt === null);
  assert.equal(
    readFileSync(path.join(dir, DECISION_HANDLED_FILE), "utf8")
      .trim()
      .split("\n").length,
    1,
  );
});
