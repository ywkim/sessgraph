import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runDecisionResolve } from "./decision-resolve.js";
import {
  DECISION_HANDLED_FILE,
  DECISIONS_FILE,
  decisionViews,
  recordDecision,
} from "./decisions.js";

const Q = {
  id: "f1",
  title: "잠금 대기",
  body: "설명",
  options: [{ value: "code", label: "코드를 고침", detail: "약 5줄" }],
};

function run(args: string[], now = new Date("2030-01-01T00:00:10.000Z")) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runDecisionResolve(
    args,
    (l) => out.push(l),
    (l) => err.push(l),
    now,
  );
  return { code, out, err };
}

test("decision-resolve: 처리한 질문을 내리고 지연을 보고한다", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-resolve-"));
  writeFileSync(path.join(dir, DECISIONS_FILE), JSON.stringify([Q]));
  const v = decisionViews(dir);
  assert.ok(v.ok);
  assert.equal(recordDecision(dir, "f1", "code", v.decisions[0]!.rev).ok, true);

  const r = run(["f1", "--cache-dir", dir]);
  assert.equal(r.code, 0);
  assert.match(r.out[0]!, /처리 기록: f1 답 code .*지연 \d+초/);
  const handled = JSON.parse(
    readFileSync(path.join(dir, DECISION_HANDLED_FILE), "utf8").trim(),
  ) as { id: string; value: string; at: string };
  assert.equal(handled.id, "f1");
  assert.equal(handled.value, "code");
  assert.equal(handled.at, "2030-01-01T00:00:10.000Z");
  assert.deepEqual(decisionViews(dir), { ok: true, decisions: [] });
});

test("decision-resolve: 인자가 없거나 질문이 없으면 종료 코드 2이고 기록하지 않는다", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-resolve-"));
  writeFileSync(path.join(dir, DECISIONS_FILE), JSON.stringify([Q]));
  assert.equal(run(["--cache-dir", dir]).code, 2);
  assert.equal(run(["f1", "f2", "--cache-dir", dir]).code, 2);
  assert.equal(run(["--nope"]).code, 2);
  const miss = run(["p9", "--cache-dir", dir]);
  assert.equal(miss.code, 2);
  assert.match(miss.err[0]!, /떠 있는 결정이 아닙니다/);
  assert.throws(() => readFileSync(path.join(dir, DECISION_HANDLED_FILE)));
});
