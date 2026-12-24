import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { parseArgs } from "node:util";

import { buildIndexDetailed } from "../core/build-index.js";
import {
  buildRevertPlan,
  RevertValidationError,
  withRestoredParents,
} from "../core/revert.js";
import type {
  ErrorCode,
  RevertResult,
  SurgeryLogEntry,
} from "../core/types.js";
import { errorEnvelope, okEnvelope, printEnvelope } from "./envelope.js";
import { assertNoOtherOpenHandles } from "./open-handles.js";
import {
  appendSurgeryLog,
  uniqueBackupPath,
  writeWithParents,
} from "./reattach.js";

export async function runRevert(
  argv: readonly string[],
  write?: (chunk: string) => void,
): Promise<number> {
  let values: {
    last?: boolean;
    to?: string;
    commit?: boolean;
    json?: boolean;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        last: { type: "boolean", default: false },
        to: { type: "string" },
        commit: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    return fail(
      false,
      "UNKNOWN_ARGUMENT",
      `인자 파싱 실패: ${(err as Error).message}`,
      write,
    );
  }

  const json = Boolean(values.json);

  const file = positionals[0];
  if (!file) {
    return fail(json, "MISSING_ARGUMENT", "세션 파일 경로가 필요합니다", write);
  }
  if (!existsSync(file)) {
    return fail(
      json,
      "FILE_NOT_FOUND",
      `파일을 찾을 수 없습니다: ${file}`,
      write,
    );
  }
  if (values.last && values.to !== undefined) {
    return fail(
      json,
      "UNKNOWN_ARGUMENT",
      "--last와 --to는 함께 쓸 수 없습니다",
      write,
    );
  }

  const surgeryLogPath = `${file}.surgery.log`;
  if (!existsSync(surgeryLogPath)) {
    return fail(json, "FILE_NOT_FOUND", "되돌릴 수술 이력이 없습니다", write);
  }

  const log = parseSurgeryLog(surgeryLogPath);
  const mode = values.to !== undefined ? { to: values.to } : ("last" as const);

  // 읽는 동안이나 그 뒤에 줄이 덧붙었는지 교체 직전에 견준다
  const before = statSync(file);
  let index, nodes;
  try {
    ({ index, nodes } = buildIndexDetailed(file));
  } catch (err) {
    return fail(json, "SCHEMA_DRIFT", (err as Error).message, write);
  }
  let plan;
  try {
    plan = buildRevertPlan(log, mode, index, nodes);
  } catch (err) {
    if (err instanceof RevertValidationError) {
      return fail(json, err.code, err.message, write);
    }
    throw err;
  }
  const kept = `나머지 줄은 모두 그대로 남습니다 (수술 뒤 시각이 찍힌 대화 기록 ${plan.laterRecordCount}개 포함)`;

  if (!values.commit) {
    const result: RevertResult = { plan, committed: false };
    if (json) {
      printEnvelope(okEnvelope("revert", result), write);
    } else {
      console.log(
        `되돌릴 대상: ${plan.targetEntries.length}건 (${plan.targetEntries.map((e) => e.reason).join(", ")})`,
      );
      console.log(`부모를 되돌릴 줄: ${plan.restores.length}개. ${kept}`);
      console.log(`복원 후 예상 체인 길이: ${plan.expectedChainLength}`);
      console.log(
        "dry-run — 파일을 수정하지 않았습니다. 적용하려면 --commit을 추가하세요",
      );
    }
    return 0;
  }

  try {
    accessSync(file, fsConstants.W_OK);
  } catch {
    return fail(
      json,
      "FILE_NOT_WRITABLE",
      `쓰기 권한이 없습니다: ${file}`,
      write,
    );
  }
  try {
    assertNoOtherOpenHandles(file);
  } catch (err) {
    return fail(json, "FILE_NOT_WRITABLE", (err as Error).message, write);
  }
  const fileMode = before.mode & 0o777;

  const preRevertBackupPath = uniqueBackupPath(file);
  const tempPath = `${file}.tmp.${process.pid}.${Date.now()}`;
  copyFileSync(file, preRevertBackupPath, fsConstants.COPYFILE_EXCL);
  try {
    const edits = plan.restores.map((r) => ({
      node: nodes.get(r.uuid)!,
      parent: r.to,
    }));
    await writeWithParents(file, tempPath, edits, fileMode);
    chmodSync(tempPath, fileMode);
    const written = buildIndexDetailed(tempPath);
    const now = statSync(file);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
      throw new Error(
        "되돌리는 동안 세션 파일이 바뀌었습니다. 다시 실행하세요",
      );
    }
    // 크기까지 맞춰 보아야 uuid가 없는 줄이 상한 것도 걸린다
    const bytes = (parent: string | null) => JSON.stringify(parent).length;
    const grown = plan.restores.map((r) => bytes(r.to) - bytes(r.from));
    const expected = [...withRestoredParents(nodes, plan.restores)];
    const same =
      statSync(tempPath).size === grown.reduce((a, b) => a + b, before.size) &&
      written.index.totalLines === index.totalLines &&
      written.nodes.size === expected.length &&
      expected.every(
        ([u, n]) => written.nodes.get(u)?.parentUuid === n.parentUuid,
      );
    if (!same) throw new Error("되돌린 결과가 계획과 달라 적용하지 않았습니다");
    await rename(tempPath, file);
  } catch (err) {
    rmSync(tempPath, { force: true });
    // 그 사이 세션 파일이 줄었으면 이 백업이 유일한 사본일 수 있어 남긴다
    const left = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (left >= before.size) rmSync(preRevertBackupPath, { force: true });
    return fail(json, "FILE_NOT_WRITABLE", (err as Error).message, write);
  }

  const entry: SurgeryLogEntry = {
    timestamp: new Date().toISOString(),
    kind: "revert",
    revertedEntries: plan.targetEntries.map((e) => e.timestamp),
    reason: `되돌리기: ${plan.targetEntries.length}건 (${plan.targetEntries.map((e) => e.reason).join("; ")})`,
    backupPath: preRevertBackupPath,
  };
  appendSurgeryLog(surgeryLogPath, entry, fileMode);

  const result: RevertResult = {
    plan,
    committed: true,
    preRevertBackupPath,
    surgeryLogPath,
  };
  if (json) {
    printEnvelope(okEnvelope("revert", result), write);
  } else {
    console.log(
      `${plan.targetEntries.length}건을 되돌렸습니다. 구조적으로 ${plan.expectedChainLength}개 노드가 이었던 상태로 돌아갔습니다`,
    );
    console.log(kept);
    console.log(`되돌리기 직전 백업: ${preRevertBackupPath}`);
    console.log(`수술 로그: ${surgeryLogPath}`);
    console.log(
      "실제로 이전 내용을 기억하는지는 세션을 재개해 직접 확인하세요",
    );
  }
  return 0;
}

function parseSurgeryLog(path: string): SurgeryLogEntry[] {
  const text = readFileSync(path, "utf8").trimEnd();
  if (text === "") return [];
  return text.split("\n").map((line) => JSON.parse(line) as SurgeryLogEntry);
}

function fail(
  json: boolean,
  code: ErrorCode,
  message: string,
  write?: (chunk: string) => void,
): number {
  if (json) {
    printEnvelope(errorEnvelope("revert", code, message, []), write);
  } else {
    console.error(message);
  }
  return 2;
}
