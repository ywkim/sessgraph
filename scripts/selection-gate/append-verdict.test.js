/**
 * 판정 기록 문지기 시험. 합성 데이터만 쓴다(실제 검색어·세션 이름 없음).
 * 느슨해짐 방지: REJECT는 한 건도 통과하면 안 되고 ACCEPT는 모두 통과해야 한다.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendVerdict, check } from "./append-verdict.js";

const REC = "기록 본문";
const BASE = {
  at: "2026-12-08T00:00:00Z",
  candidate: "후보",
  record: REC,
  record_sha256: createHash("sha256").update(REC).digest("hex"),
  verdict: "승인",
  reviewer_text: "원문",
  reviewer_id: "a1",
  pr: null,
  blind_pain: "없음: 이번에 새로 들어온 것이 없다",
};
const GOOD_ITEM = "- 항목 하나 | 재는 중 | 장치 C가 12-01부터 잼";
const mk = (over) => ({ ...BASE, ...over });
const noCandidate = (bp) => mk({ verdict: "후보 없음", blind_pain: bp });
const without = (k) =>
  Object.fromEntries(Object.entries(BASE).filter(([x]) => x !== k));

const REJECT = {
  "필드 없음": without("blind_pain"),
  "모르는 필드": mk({ extra: 1 }),
  "at 형식": mk({ at: "2026-12-08" }),
  "빈 reviewer_text": mk({ reviewer_text: " " }),
  "나쁜 verdict": mk({ verdict: "보류" }),
  "pr 문자열": mk({ pr: "1" }),
  "해시 불일치": mk({ record_sha256: "0".repeat(64) }),
  "blind_pain 빔": mk({ blind_pain: " " }),
  "없음 이유 짧음": mk({ blind_pain: "없음: 짧다" }),
  "항목 형식 아님": noCandidate("그냥 문장이다 그냥 문장이다"),
  "상태 모름": noCandidate("- 항목 | 알 수 없음 | 근거가 충분히 길다"),
  미룸: noCandidate("- 항목 | 장치 제안함 | 12-16 이후에 따진다"),
  "장치 후보 아님 근거 없음": noCandidate(
    "- 항목 | 장치 후보 아님 | 그냥 하지 않는다",
  ),
  "한 항목만 나쁨": noCandidate(
    `${GOOD_ITEM}\n- 항목 | 모름 | 근거가 충분히 길다`,
  ),
  "객체 아님": [],
};
const ACCEPT = {
  "승인 없음": BASE,
  "후보 없음 없음": noCandidate("없음: 이번에 새로 들어온 것이 없다"),
  "후보 없음 항목": noCandidate(GOOD_ITEM),
  "후보 없음 여러 항목": noCandidate(
    `${GOOD_ITEM}\n- 항목 둘 | 기록 불가 | 포기하면 줄이 남지 않는다`,
  ),
  "장치 후보 아님": noCandidate(
    "- 항목 | 장치 후보 아님 | E1 미충족: 비용 로그 필드가 서버에 없다",
  ),
};

for (const [name, d] of Object.entries(REJECT)) {
  test(`거부: ${name}`, () => assert.ok(check(d).length > 0));
}
for (const [name, d] of Object.entries(ACCEPT)) {
  test(`통과: ${name}`, () => assert.deepEqual(check(d), []));
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
}

test("덧붙이기만 한다: 앞 내용은 그대로", () => {
  const dir = tmp();
  const tgt = path.join(dir, "v.jsonl");
  const src = path.join(dir, "n.json");
  fs.writeFileSync(tgt, '{"a":1}\n');
  fs.writeFileSync(src, JSON.stringify(BASE));
  assert.equal(
    appendVerdict(src, tgt, () => {}),
    0,
  );
  const after = fs.readFileSync(tgt, "utf8");
  assert.ok(after.startsWith('{"a":1}\n'));
  assert.equal(after.trimEnd().split("\n").length, 2);
});

test("개행으로 끝나지 않는 기록 파일은 거부", () => {
  const dir = tmp();
  const tgt = path.join(dir, "v.jsonl");
  const src = path.join(dir, "n.json");
  fs.writeFileSync(tgt, '{"a":1}');
  fs.writeFileSync(src, JSON.stringify(BASE));
  assert.equal(
    appendVerdict(src, tgt, () => {}),
    1,
  );
  assert.equal(fs.readFileSync(tgt, "utf8"), '{"a":1}');
});

test("심볼릭 링크 경로로 실행해도 덧붙이거나 비0으로 끝난다", () => {
  const dir = tmp();
  const link = path.join(dir, "link");
  fs.symlinkSync(import.meta.dirname, link);
  const tgt = path.join(dir, "v.jsonl");
  const src = path.join(dir, "n.json");
  fs.writeFileSync(src, JSON.stringify(BASE));
  const r = spawnSync(
    process.execPath,
    [path.join(link, "append-verdict.js"), src, "--target", tgt],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(tgt, "utf8").trimEnd().split("\n").length, 1);
});

test("확장자 없이 실행해도 덧붙인다", () => {
  const dir = tmp();
  const tgt = path.join(dir, "v.jsonl");
  const src = path.join(dir, "n.json");
  fs.writeFileSync(src, JSON.stringify(BASE));
  const r = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "append-verdict"), src, "--target", tgt],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(tgt, "utf8").trimEnd().split("\n").length, 1);
});

test("검사에 걸리면 아무것도 쓰지 않는다", () => {
  const dir = tmp();
  const tgt = path.join(dir, "v.jsonl");
  const src = path.join(dir, "n.json");
  fs.writeFileSync(src, JSON.stringify(mk({ verdict: "보류" })));
  assert.equal(
    appendVerdict(src, tgt, () => {}),
    1,
  );
  assert.equal(fs.existsSync(tgt), false);
});
