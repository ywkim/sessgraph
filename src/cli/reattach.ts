import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  readSync,
  openSync,
  closeSync,
  appendFileSync,
  statSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

import { buildIndexDetailed } from "../core/build-index.js";
import {
  buildReattachPlan,
  ReattachValidationError,
} from "../core/reattach.js";
import type {
  CommandWarning,
  ErrorCode,
  NodeIndex,
  ReattachPlan,
  ReattachResult,
  SurgeryLogEntry,
} from "../core/types.js";
import { errorEnvelope, okEnvelope, printEnvelope } from "./envelope.js";
import { assertNoOtherOpenHandles } from "./open-handles.js";

export async function runReattach(
  argv: readonly string[],
  write?: (chunk: string) => void,
): Promise<number> {
  let values: {
    uuid?: string;
    parent?: string;
    reason?: string;
    commit?: boolean;
    json?: boolean;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        uuid: { type: "string" },
        parent: { type: "string" },
        reason: { type: "string" },
        commit: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    return fail(
      false,
      "UNKNOWN_ARGUMENT",
      `인자 파싱 실패: ${(err as Error).message}`,
      [],
      write,
    );
  }

  const json = Boolean(values.json);

  const file = positionals[0];
  if (!file) {
    return fail(
      json,
      "MISSING_ARGUMENT",
      "세션 파일 경로가 필요합니다",
      [],
      write,
    );
  }
  if (!existsSync(file)) {
    return fail(
      json,
      "FILE_NOT_FOUND",
      `파일을 찾을 수 없습니다: ${file}`,
      [],
      write,
    );
  }
  if (!values.uuid) {
    return fail(json, "MISSING_ARGUMENT", "--uuid는 필수입니다", [], write);
  }
  if (!values.parent) {
    return fail(json, "MISSING_ARGUMENT", "--parent는 필수입니다", [], write);
  }
  if (!values.reason || values.reason.trim() === "") {
    return fail(json, "EMPTY_REASON", "사유를 입력해야 합니다", [], write);
  }

  let index;
  let nodes;
  try {
    ({ index, nodes } = buildIndexDetailed(file));
  } catch (err) {
    return fail(json, "SCHEMA_DRIFT", (err as Error).message, [], write);
  }

  let plan: ReattachPlan;
  try {
    plan = buildReattachPlan(
      index,
      nodes,
      values.uuid,
      values.parent,
      values.reason,
    );
  } catch (err) {
    if (err instanceof ReattachValidationError) {
      return fail(json, err.code, err.message, nextActionsFor(err.code), write);
    }
    throw err;
  }

  if (plan.previousParent === plan.newParent) {
    const result: ReattachResult = { plan, committed: false };
    if (json) {
      printEnvelope(okEnvelope("reattach", result), write);
    } else {
      console.log("이미 연결되어 있습니다. 변경 사항 없음");
    }
    return 0;
  }

  if (!values.commit) {
    const result: ReattachResult = { plan, committed: false };
    if (json) {
      printEnvelope(okEnvelope("reattach", result), write);
    } else {
      console.log(
        `${plan.targetUuid} (현재 부모: ${plan.previousParent ?? "없음"}) → ${plan.newParent}로 연결`,
      );
      console.log(
        `체인 길이: ${plan.beforeChainLength} → ${plan.afterChainLength}`,
      );
      console.log(
        "dry-run — 파일을 수정하지 않았습니다. 적용하려면 --commit을 추가하세요",
      );
      console.log(RECALL_NOTICE);
    }
    return 0;
  }

  const target = nodes.get(plan.targetUuid);
  if (!target) {
    // buildReattachPlan이 이미 존재를 확인했으므로 도달할 수 없다.
    throw new Error("내부 오류: 대상 노드를 다시 찾을 수 없습니다");
  }

  try {
    const { result, warnings } = await applyReattach(file, plan, target);
    if (json) {
      printEnvelope(okEnvelope("reattach", result, warnings), write);
    } else {
      console.log(
        `${plan.targetUuid} (현재 부모: ${plan.previousParent ?? "없음"}) → ${plan.newParent}로 연결`,
      );
      console.log(
        `체인 길이: ${plan.beforeChainLength} → ${plan.afterChainLength}`,
      );
      for (const warning of warnings) {
        console.warn(warning.message);
      }
      console.log(`백업: ${result.backupPath}`);
      console.log(`수술 로그: ${result.surgeryLogPath}`);
      console.log(RECALL_NOTICE);
      console.log(
        "체인 길이가 늘었습니다. 실제로 이전 내용을 기억하는지는 세션을 재개해 직접 확인하세요",
      );
    }
    return 0;
  } catch (err) {
    return fail(json, "FILE_NOT_WRITABLE", (err as Error).message, [], write);
  }
}

/** 부모를 이어도 재개한 모델에 앞 대화가 들어가지 않은 시험 결과. 잰 범위만 말한다. */
export const RECALL_NOTICE =
  "주의: Claude Code 2.1.354에서 작은 합성 세션으로 시험했을 때(2026-12-24, 수동 컴팩트, `claude -p` 재개) 컴팩트로 끊긴 곳을 부모만 이은 세션은 앞 대화를 기억하지 못했습니다. 다른 버전·조건은 시험하지 않았습니다";

/** `ReattachValidationError`의 코드별로 실행 가능한 다음 행동을 제시한다. */
export function nextActionsFor(code: ErrorCode): readonly string[] {
  if (code === "AMBIGUOUS_DUPLICATE") {
    return ["sessgraph inspect --json"];
  }
  return [];
}

function fail(
  json: boolean,
  code: ErrorCode,
  message: string,
  nextActions: readonly string[] = [],
  write?: (chunk: string) => void,
): number {
  if (json) {
    printEnvelope(errorEnvelope("reattach", code, message, nextActions), write);
  } else {
    console.error(message);
  }
  return 2;
}

/**
 * 대상 줄의 `parentUuid` 값만 바꿔 파일을 수정한다. 나머지 줄과 대상 줄의
 * 다른 필드는 바이트 단위로 원본 그대로 유지한다 — 재직렬화하지 않는다
 * (docs/design/20260901-2309-reattach-command.tdd.md "고려한 대안 & 기각 이유").
 */
export async function applyReattach(
  filePath: string,
  plan: ReattachPlan,
  target: NodeIndex,
): Promise<{ result: ReattachResult; warnings: readonly CommandWarning[] }> {
  try {
    accessSync(filePath, fsConstants.W_OK);
  } catch {
    throw new Error(`쓰기 권한이 없습니다: ${filePath}`);
  }
  assertNoOtherOpenHandles(filePath);
  const fileMode = statSync(filePath).mode & 0o777;

  const originalLine = readLineAt(
    filePath,
    target.byteOffset,
    target.byteLength,
  );
  const newLine = replaceParentUuid(originalLine, plan.newParent);

  // 사후 검증: parentUuid를 뺀 키 집합이 그대로인지 확인한다. 문자열
  // 치환이라 원래 바뀔 수 없지만, compactMetadata/preservedMessages
  // 보존이 ADR-0002의 핵심 전제이므로 회귀가 있으면 침묵하지 않고 경고한다
  // (docs/spec/20260901-2309-reattach-command.spec.md "엣지 케이스").
  // `--json`에서는 stderr에 아무것도 쓰지 않는다 — 경고는 봉투의 `warnings`로
  // 옮긴다 (docs/spec/20260903-1218-machine-readable-output.spec.md "출력 스트림 규약").
  const warnings = keysDroppedWarnings(originalLine, newLine);

  const backupPath = uniqueBackupPath(filePath);
  copyFileSync(filePath, backupPath, fsConstants.COPYFILE_EXCL);

  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeWithParents(
    filePath,
    tempPath,
    [{ node: target, parent: plan.newParent }],
    fileMode,
  );
  // 만들 때 준 모드는 umask가 가린 비트가 있을 수 있어 rename 전에 원본 모드로 맞춘다.
  // 세션 파일은 자격증명이 섞인 텍스트라 소유자 전용 권한을 이어 가야 한다(ADR-0008).
  chmodSync(tempPath, fileMode);
  await rename(tempPath, filePath);

  const surgeryLogPath = `${filePath}.surgery.log`;
  const entry: SurgeryLogEntry = {
    timestamp: new Date().toISOString(),
    kind: "reattach",
    targetUuid: plan.targetUuid,
    previousParent: plan.previousParent,
    newParent: plan.newParent,
    reason: plan.reason,
    backupPath,
  };
  appendSurgeryLog(surgeryLogPath, entry, fileMode);

  return {
    result: { plan, committed: true, backupPath, surgeryLogPath },
    warnings,
  };
}

/**
 * 수술 로그에 한 줄을 덧붙인다. 로그를 새로 만들 때는 `mode`(세션 파일의 모드)로
 * 맞춘다 — 사유 문장이 들어가므로 세션 파일보다 넓은 권한으로 만들지 않는다.
 */
export function appendSurgeryLog(
  logPath: string,
  entry: SurgeryLogEntry,
  mode: number,
): void {
  const existed = existsSync(logPath);
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { mode });
  if (!existed) chmodSync(logPath, mode); // umask가 가린 비트를 되돌린다
}

function readLineAt(
  filePath: string,
  byteOffset: number,
  byteLength: number,
): string {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(byteLength);
    readSync(fd, buf, 0, byteLength, byteOffset);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const PARENT_UUID_PATTERN = /("parentUuid"\s*:\s*)(?:null|"[^"]*")/;

function replaceParentUuid(line: string, newParent: string | null): string {
  if (!PARENT_UUID_PATTERN.test(line)) {
    throw new Error("대상 줄에서 parentUuid 필드를 찾지 못했습니다");
  }
  return line.replace(
    PARENT_UUID_PATTERN,
    (_, key: string) => key + JSON.stringify(newParent),
  );
}

function keysDroppedWarnings(
  originalLine: string,
  newLine: string,
): readonly CommandWarning[] {
  const originalKeys = new Set(
    Object.keys(JSON.parse(originalLine) as Record<string, unknown>).filter(
      (k) => k !== "parentUuid",
    ),
  );
  const newKeys = new Set(
    Object.keys(JSON.parse(newLine) as Record<string, unknown>).filter(
      (k) => k !== "parentUuid",
    ),
  );
  const missing = [...originalKeys].filter((k) => !newKeys.has(k));
  if (missing.length === 0) return [];
  return [
    {
      code: "KEYS_DROPPED",
      message: `경고: 재작성 후 사라진 필드가 있습니다 (${missing.join(", ")}) — compactMetadata/preservedMessages 보존을 확인하세요 (ADR-0002)`,
    },
  ];
}

/** 고른 줄의 `parentUuid`만 바꿔 새 파일에 쓴다. 나머지 바이트는 그대로 흘려보낸다. */
export async function writeWithParents(
  sourcePath: string,
  destPath: string,
  edits: readonly { node: NodeIndex; parent: string | null }[],
  mode: number,
): Promise<void> {
  async function* chunks() {
    let pos = 0;
    for (const { node, parent } of edits.toSorted(
      (a, b) => a.node.byteOffset - b.node.byteOffset,
    )) {
      const { byteOffset, byteLength } = node;
      if (byteOffset > pos) {
        yield* createReadStream(sourcePath, {
          start: pos,
          end: byteOffset - 1,
        });
      }
      yield replaceParentUuid(
        readLineAt(sourcePath, byteOffset, byteLength),
        parent,
      );
      pos = byteOffset + byteLength;
    }
    yield* createReadStream(sourcePath, { start: pos });
  }
  await pipeline(chunks, createWriteStream(destPath, { mode }));
}

/**
 * `{file}.bak.{YYYYMMDDTHHmm}` 형식. 같은 분 안에 재시도하면 초 단위,
 * 그래도 충돌하면 일련번호를 붙여 기존 백업을 덮어쓰지 않는다
 * (src/cli/CLAUDE.md "쓰기 규칙" 3번).
 */
export function uniqueBackupPath(filePath: string): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("");
  const time = `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;

  const minuteCandidate = `${filePath}.bak.${stamp}T${time}`;
  if (!existsSync(minuteCandidate)) return minuteCandidate;

  const seconds = String(now.getSeconds()).padStart(2, "0");
  const secondCandidate = `${minuteCandidate}${seconds}`;
  if (!existsSync(secondCandidate)) return secondCandidate;

  for (let serial = 1; ; serial++) {
    const candidate = `${secondCandidate}.${serial}`;
    if (!existsSync(candidate)) return candidate;
  }
}
