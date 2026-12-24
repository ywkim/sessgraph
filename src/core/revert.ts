import { countSubtree } from "./reattach.js";
import type {
  ErrorCode,
  IndexResult,
  NodeIndex,
  ParentRestore,
  RevertPlan,
  SurgeryLogEntry,
} from "./types.js";

/**
 * `revert` 사전 검증 실패를 나타낸다. `reattach`/`verify`의 검증 오류
 * 클래스와 같은 형태다 (docs/spec/20260902-0411-revert-command.spec.md
 * "엣지 케이스 & 에러 처리").
 */
export class RevertValidationError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode,
  ) {
    super(message);
  }
}

/** `--last` | `--to <timestamp>` 중 하나를 고른다 (Spec "Interface"). */
export type RevertMode = "last" | { readonly to: string };

/** 되돌릴 대상 항목을 고른다. 이미 되돌린 수술은 대상이 아니다 (Spec "엣지 케이스"). */
export function selectRevertTargets(
  log: readonly SurgeryLogEntry[],
  mode: RevertMode,
): readonly SurgeryLogEntry[] {
  const last = log.at(-1);
  if (!last) {
    throw new RevertValidationError(
      "되돌릴 수술 이력이 없습니다",
      "FILE_NOT_FOUND",
    );
  }
  if (mode === "last") {
    if (last.kind !== "revert") return [last];
    throw new RevertValidationError(
      "마지막 항목이 되돌리기입니다. 더 앞의 수술은 --to로 되돌리고, 다시 이으려면 reattach를 쓰세요",
      "NOT_REATTACHABLE",
    );
  }

  const since = log.filter((e) => e.timestamp >= mode.to);
  if (since.length === 0) {
    throw new RevertValidationError(
      "해당 시점 이후 수술 이력이 없습니다",
      "TARGET_NOT_FOUND",
    );
  }
  const reverted = new Set(log.flatMap((e) => e.revertedEntries ?? []));
  const targets = since.filter(
    (e) => e.kind !== "revert" && !reverted.has(e.timestamp),
  );
  if (targets.length === 0) {
    throw new RevertValidationError(
      "해당 구간은 이미 되돌려졌습니다",
      "NOT_REATTACHABLE",
    );
  }
  return targets;
}

/**
 * 지금 파일의 노드로 되돌리기 계획을 세운다. 수술한 줄의 지금 부모가 로그와
 * 다르면 그 사이 다른 것이 바꾼 것이므로 추측하지 않고 중단한다 (ADR-0004).
 */
export function buildRevertPlan(
  log: readonly SurgeryLogEntry[],
  mode: RevertMode,
  index: IndexResult,
  nodes: ReadonlyMap<string, NodeIndex>,
): RevertPlan {
  const targetEntries = selectRevertTargets(log, mode);
  const byUuid = new Map<string, ParentRestore>();
  for (const e of targetEntries) {
    const uuid = e.targetUuid;
    const stop = (why: string, code: ErrorCode): never => {
      throw new RevertValidationError(`${why} (수술 ${e.timestamp})`, code);
    };
    if (!uuid || !e.newParent || e.previousParent === undefined) {
      return stop("수술 로그에 대상이나 이전 부모가 없습니다", "SCHEMA_DRIFT");
    }
    const earlier = byUuid.get(uuid);
    if (earlier && earlier.from !== e.previousParent) {
      stop("같은 줄의 수술 이력이 이어지지 않습니다", "SCHEMA_DRIFT");
    }
    const to = earlier ? earlier.to : e.previousParent;
    byUuid.set(uuid, { uuid, from: e.newParent, to });
  }
  const restores = [...byUuid.values()];
  for (const { uuid, from } of restores) {
    const stop = (why: string, code: ErrorCode): never => {
      throw new RevertValidationError(`${why}: ${uuid}`, code);
    };
    const parent = nodes.get(uuid)?.parentUuid;
    // 같은 uuid가 여러 줄이어도 수술 결과를 가진 줄이 하나면 그 줄이다
    const duplicate = index.unresolvedDuplicates.find((d) => d.uuid === uuid);
    const operated = duplicate?.conflictingParents.filter((p) => p === from);
    if (operated && (operated.length !== 1 || parent !== from)) {
      stop("수술한 줄을 하나로 정할 수 없습니다", "AMBIGUOUS_DUPLICATE");
    }
    if (parent === undefined) stop("수술한 줄이 없습니다", "TARGET_NOT_FOUND");
    if (parent !== from) {
      stop("수술한 줄의 부모가 수술 뒤 바뀌었습니다", "NOT_REATTACHABLE");
    }
  }

  const first = targetEntries[0]!;
  const restored = withRestoredParents(nodes, restores);
  const [root] = restores.map(({ uuid }) => rootOf(uuid, restored));
  return {
    targetEntries,
    restores,
    laterRecordCount: [...nodes.values()].filter(
      (n) => n.timestamp !== null && n.timestamp > first.timestamp,
    ).length,
    expectedChainLength: countSubtree(root!, restored),
  };
}

/** 부모를 따라 올라가 닿는 끝. 되돌린 결과에 순환이 생기면 중단한다. */
function rootOf(uuid: string, nodes: ReadonlyMap<string, NodeIndex>): string {
  const seen = new Set<string>();
  for (let cursor = uuid; ;) {
    if (seen.has(cursor)) {
      throw new RevertValidationError(
        `되돌리면 순환이 생겨 적용할 수 없습니다: ${uuid}`,
        "CYCLE_DETECTED",
      );
    }
    seen.add(cursor);
    const parent = nodes.get(cursor)!.parentUuid;
    if (parent === null || !nodes.has(parent)) return cursor;
    cursor = parent;
  }
}

/** 되돌린 뒤의 노드. 쓴 파일이 계획과 같은지 견주는 데도 쓴다. */
export function withRestoredParents(
  nodes: ReadonlyMap<string, NodeIndex>,
  restores: readonly ParentRestore[],
): Map<string, NodeIndex> {
  const result = new Map(nodes);
  for (const { uuid, to } of restores) {
    result.set(uuid, { ...nodes.get(uuid)!, parentUuid: to });
  }
  return result;
}
