import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DECISION_ANSWERS_FILE,
  DECISIONS_FILE,
  decisionViews,
  recordDecision,
} from "./decisions.js";

function dirWith(questions: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-decisions-"));
  writeFileSync(path.join(dir, DECISIONS_FILE), JSON.stringify(questions));
  return dir;
}

const Q = [
  {
    id: "f1",
    title: "잠금 대기",
    body: "설명",
    options: [
      { value: "code", label: "코드를 고침", detail: "약 5줄" },
      { value: "hold", label: "둠" },
    ],
  },
];

test("질문 파일이 없으면 빈 목록이다", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-decisions-"));
  assert.deepEqual(decisionViews(dir), { ok: true, decisions: [] });
});

test("떠 있는 보기를 누르면 한 줄이 남고 가장 나중 답이 보인다", () => {
  const dir = dirWith(Q);
  assert.equal(recordDecision(dir, "f1", "code").ok, true);
  assert.equal(recordDecision(dir, "f1", "hold").ok, true);
  const v = decisionViews(dir);
  assert.ok(v.ok);
  assert.equal(v.decisions[0]!.answer!.value, "hold");
  const file = path.join(dir, DECISION_ANSWERS_FILE);
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("없는 질문은 404, 없는 보기는 400이고 기록하지 않는다", () => {
  const dir = dirWith(Q);
  const a = recordDecision(dir, "p9", "code");
  assert.ok(!a.ok && a.status === 404);
  const b = recordDecision(dir, "f1", "spec");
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
