#!/usr/bin/env node

/**
 * 개선 순환의 판정 기록(JSONL)에 새 줄을 덧붙이는 유일한 길.
 *
 * 사용: node scripts/selection-gate/append-verdict.js <새 줄 JSON 파일> [--target <기록 파일>]
 *
 * 하나라도 어긋나면 아무것도 쓰지 않고 이유를 내며 종료 코드 1로 끝난다.
 * - 필수 필드: at, candidate, record, record_sha256, verdict, reviewer_text,
 *   reviewer_id, pr, blind_pain
 * - record_sha256은 record 본문의 sha256 16진수 전체와 같아야 한다
 * - verdict는 승인·반려·후보 없음·기준 제안 중 하나
 * - blind_pain(기록이 못 보는 고통)은 비어 있지 않아야 한다. 없으면 "없음: <이유>"
 * - verdict가 후보 없음이고 blind_pain이 "없음"으로 시작하지 않으면 항목마다 한 줄이다:
 *   "- <항목> | <상태> | <근거>". 상태는 재는 중·장치 제안함·기록 불가·장치 후보 아님.
 *   "장치 후보 아님"의 근거는 "E1 미충족: 비용|오염|모름 아님"으로 시작하고,
 *   어떤 항목도 나중·이후로 미루는 표현을 근거로 쓸 수 없다
 * - 지난 줄은 읽기만 하고 고치지 않는다. 파일은 append 모드로만 연다
 *
 * 기록 파일에는 실제 검색어·세션 이름이 들어가므로 이 저장소에 두지 않는다.
 * 이 스크립트와 시험(합성 데이터만 사용)만 저장소에 둔다.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_TARGET = path.join(
  os.homedir(),
  ".local/state/sessgraph/selection/verdicts.jsonl",
);
export const VERDICTS = new Set(["승인", "반려", "후보 없음", "기준 제안"]);
export const REQUIRED = [
  "at",
  "candidate",
  "record",
  "record_sha256",
  "verdict",
  "reviewer_text",
  "reviewer_id",
  "pr",
  "blind_pain",
];
// blind_pain: 사용 기록이 못 보는 고통. 상태: 재는 중(이미 재는 장치가 있음),
// 장치 제안함(측정 장치를 제안함), 기록 불가(포기처럼 줄이 안 남음),
// 장치 후보 아님(E1 조건 하나를 못 맞춤). E1은 측정 장치를 만들 조건 셋이다:
// 비용이 작을 것, 시험·자동 호출이 실제 사용을 오염시키지 않을 것, 기록으로 알게 되는 것이 지금 모름일 것.
const STATES = ["재는 중", "장치 제안함", "기록 불가", "장치 후보 아님"];
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ITEM_RE = new RegExp(`^- (.+?) \\| (${STATES.join("|")}) \\| (.{5,})$`);
const E1_RE = /^E1 미충족: (비용|오염|모름 아님)/;
const DEFER_RE = /나중|이후에 따|다음에 따|이후 따진|미룬|따진다/;

const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";

/** 새 줄 하나를 검사해 어긋난 이유 목록을 돌려준다(비면 통과). */
export function check(d) {
  if (d === null || typeof d !== "object" || Array.isArray(d)) {
    return ["최상위가 객체가 아니다"];
  }
  const errs = [];
  for (const k of REQUIRED) {
    if (!(k in d)) errs.push(`필드 없음: ${k}`);
  }
  const extra = Object.keys(d).filter((k) => !REQUIRED.includes(k));
  if (extra.length > 0) errs.push(`모르는 필드: ${extra.sort().join(", ")}`);
  if (errs.length > 0) return errs;

  if (!(typeof d.at === "string" && AT_RE.test(d.at))) {
    errs.push("at은 YYYY-MM-DDTHH:MM:SSZ 형식이어야 한다");
  }
  for (const k of ["candidate", "record", "reviewer_text", "reviewer_id"]) {
    if (!nonEmpty(d[k])) errs.push(`${k}가 비어 있다`);
  }
  if (!VERDICTS.has(d.verdict)) {
    errs.push(`verdict는 ${[...VERDICTS].join("·")} 중 하나여야 한다`);
  }
  if (!(d.pr === null || Number.isInteger(d.pr))) {
    errs.push("pr은 정수 또는 null이어야 한다");
  }
  if (typeof d.record === "string") {
    const want = createHash("sha256").update(d.record, "utf8").digest("hex");
    if (d.record_sha256 !== want) {
      errs.push("record_sha256이 record의 sha256과 다르다");
    }
  }
  const bp = d.blind_pain;
  if (!nonEmpty(bp)) {
    errs.push(
      "blind_pain이 비어 있다(기록이 못 보는 고통을 적거나 '없음: <이유>'로 적는다)",
    );
  } else if (bp.trim().startsWith("없음")) {
    const reason = bp
      .trim()
      .slice(2)
      .replace(/^[:： ]+/, "")
      .trim();
    if ([...reason].length < 5) {
      errs.push("blind_pain이 '없음'이면 ':' 뒤에 이유를 5자 이상 적는다");
    }
  } else if (d.verdict === "후보 없음") {
    errs.push(...checkBlindItems(bp));
  }
  return errs;
}

function checkBlindItems(bp) {
  const errs = [];
  const lines = bp
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  for (const line of lines) {
    const m = ITEM_RE.exec(line);
    const head = [...line].slice(0, 40).join("");
    if (!m) {
      errs.push(`blind_pain 항목 형식 어긋남(- 항목 | 상태 | 근거): ${head}`);
      continue;
    }
    const state = m[2];
    const why = m[3];
    if (DEFER_RE.test(why)) errs.push(`미룸 표현은 근거가 아니다: ${head}`);
    if (state === "장치 후보 아님" && !E1_RE.test(why)) {
      errs.push(
        `장치 후보 아님의 근거는 'E1 미충족: 비용|오염|모름 아님'으로 시작해야 한다: ${head}`,
      );
    }
  }
  return errs;
}

/** 검사를 통과한 줄을 target 끝에 덧붙인다. 성공이면 0, 거부면 1. */
export function appendVerdict(srcPath, target, log = console.log) {
  let d;
  try {
    d = JSON.parse(fs.readFileSync(srcPath, "utf8"));
  } catch (e) {
    log(`거부: 새 줄 JSON을 읽지 못했다: ${e.message}`);
    return 1;
  }
  const errs = check(d);
  if (errs.length > 0) {
    log("거부: 아무것도 쓰지 않았다");
    for (const e of errs) log(` - ${e}`);
    return 1;
  }
  if (fs.existsSync(target) && fs.statSync(target).size > 0) {
    const fd = fs.openSync(target, "r");
    try {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, fs.statSync(target).size - 1);
      if (last[0] !== 0x0a) {
        log("거부: 기존 파일이 개행으로 끝나지 않는다. 사람이 확인한다");
        return 1;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  const fd = fs.openSync(target, "a", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(d)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  log(`덧붙임: ${d.at} ${d.verdict} ${[...d.candidate].slice(0, 40).join("")}`);
  return 0;
}

// 이 파일이 실행 진입점인지 본다. 심볼릭 링크를 지나거나 확장자 없이 실행해도 진입으로 인식한다.
// 모듈로 불러왔을 때만 false이고, 그때는 아무것도 하지 않는 것이 의도다.
function isEntry() {
  const arg = process.argv[1];
  if (!arg) return false;
  const self = fs.realpathSync(fileURLToPath(import.meta.url));
  for (const candidate of [arg, `${arg}.js`]) {
    try {
      if (fs.realpathSync(candidate) === self) return true;
    } catch {
      // 다음 후보로 넘어간다
    }
  }
  return false;
}

if (isEntry()) {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.log(
      "사용: node scripts/selection-gate/append-verdict.js <새 줄 JSON 파일> [--target <기록 파일>]",
    );
    process.exit(2);
  }
  const ti = argv.indexOf("--target");
  const target = ti >= 0 ? argv[ti + 1] : DEFAULT_TARGET;
  process.exit(appendVerdict(argv[0], target));
}
