---
slug: 20260902-0411-revert-command
status: Current
related:
  prd: docs/prd/20260902-0411-revert-command.prd.md
  design: docs/design/20260902-0411-revert-command.tdd.md
updated: 2026-12-24
---

# Spec: `revert` 명령

## Interface

```
sessgraph revert <file> [--last | --to <ISO8601 timestamp>] [--commit]
```

- `<file>`: 필수. 세션 JSONL 파일 경로
- `--last`: 선택. 가장 최근 수술 1건만 되돌린다. `--to`와 동시 지정 불가. 둘 다 생략 시 기본값
- `--to <timestamp>`: 선택. 이 시각(포함) 이후에 발생한 수술 중 아직 되돌리지 않은 것을 모두 되돌린다
- `--commit`: 선택. 없으면 dry-run — 계획만 출력하고 파일·백업·로그 어느 것도 생성하지 않는다

종료 코드:

- `0`: 정상 실행 (dry-run 출력 또는 `--commit` 적용 모두 성공 시)
- `2`: 도구 오류 — 파일 없음, 수술 로그 없음, 대상 시점 이후 이력 없음, 수술한 줄이 로그와 맞지 않음, 실행 중 파일이 바뀜, `--last`와 `--to` 동시 지정, 쓰기 실패

## 데이터 모델

핵심 타입은 [`inspect` 명령 Spec](20260901-1337-inspect-command.spec.md#데이터-모델)의 `IndexResult`, [`reattach` 명령 Spec](20260901-2309-reattach-command.spec.md#데이터-모델)의 `ReattachResult`를 재사용한다.

이 문서에서 추가로 정의하는 타입 (구현 시 `src/core/types.ts`에 추가):

```ts
/** {file}.surgery.log 한 줄을 파싱한 결과. reattach·revert가 공통으로 남기는 항목. */
interface SurgeryLogEntry {
  readonly timestamp: string;
  readonly kind: "reattach" | "revert";
  /** kind === "reattach"일 때만 존재 */
  readonly targetUuid?: string;
  readonly previousParent?: string | null;
  readonly newParent?: string;
  /** kind === "revert"일 때만 존재 — 되돌린 대상 항목들의 timestamp 목록 */
  readonly revertedEntries?: readonly string[];
  readonly reason: string;
  readonly backupPath: string;
}

interface ParentRestore {
  readonly uuid: string;
  readonly from: string;
  readonly to: string | null;
}

interface RevertPlan {
  /** 되돌릴 대상 수술 항목 (시간 역순이 아니라 원본 순서로 보관) */
  readonly targetEntries: readonly SurgeryLogEntry[];
  /** 줄마다 한 번에 바꿀 부모. 같은 줄을 여러 번 수술했으면 가장 이른 수술 전 값 */
  readonly restores: readonly ParentRestore[];
  /** 첫 대상 수술 뒤 시각을 가진 대화 기록 수. uuid나 시각이 없는 줄은 세지 않지만 그대로 남는다 */
  readonly laterRecordCount: number;
  /** 되돌린 뒤 첫 대상 줄이 속한 조각의 노드 수 */
  readonly expectedChainLength: number;
}

interface RevertResult {
  readonly plan: RevertPlan;
  readonly committed: boolean;
  /** committed === true일 때만 존재. 되돌리기 직전 상태의 자기 백업 */
  readonly preRevertBackupPath?: string;
  readonly surgeryLogPath?: string;
}
```

`buildRevertPlan(surgeryLog, mode, index, nodes): RevertPlan`은 지금 세션 파일의 색인을 받아 계산하며 `src/core`에 둔다 — 파일을 쓰지 않는 순수 계산이다. 수술 로그 파일을 읽어 `SurgeryLogEntry[]`로 파싱하는 것과 실제 파일 쓰기는 `src/cli`에 둔다.

## 엣지 케이스 & 에러 처리

- `{file}.surgery.log`가 존재하지 않음 → 종료 코드 2, "되돌릴 수술 이력이 없습니다"
- `--last`와 `--to`를 동시 지정 → 종료 코드 2, "`--last`와 `--to`는 함께 쓸 수 없습니다"
- `--to`로 지정한 시각이 로그의 모든 항목보다 이름 (그 시각 이후 수술이 없음) → 종료 코드 2, "해당 시점 이후 수술 이력이 없습니다"
- `--to`로 지정한 시각이 이미 `revert`로 되돌려진 구간을 다시 가리킴 → `kind: "revert"` 항목과, 그 `revertedEntries`에 있는 수술은 대상에서 제외한다. 대상이 0건이 되면 종료 코드 2, "해당 구간은 이미 되돌려졌습니다"
- `--last`인데 로그의 마지막 항목이 `kind: "revert"` → 종료 코드 2(`NOT_REATTACHABLE`). 더 앞의 수술은 `--to`로 되돌리고 다시 이으려면 `reattach`를 쓰라고 안내한다
- 아래 가운데 하나라도 해당하면 **일부만 되돌리지 않고 중단**한다. 종료 코드 2, 어느 수술이나 줄이 왜 걸렸는지 명시 (ADR-0004: 애매한 상태에서 추측하지 않는다)
  - 수술한 줄이 파일에 없음 (`TARGET_NOT_FOUND`)
  - 같은 uuid가 여러 줄에 있고 수술 결과를 부모로 가진 줄이 하나가 아님 (`AMBIGUOUS_DUPLICATE`). 하나면 그 줄을 되돌린다
  - 되돌린 결과에 순환이 생김 (`CYCLE_DETECTED`)
  - 수술한 줄의 지금 부모가 로그의 마지막 수술 결과와 다름 (`NOT_REATTACHABLE`)
  - 로그 항목에 대상 uuid나 이전 부모가 없거나, 같은 줄의 수술 이력이 이어지지 않음 (`SCHEMA_DRIFT`). 이전 부모가 `null`인 것은 정상 값이다
- 이전 부모가 파일에 없는 uuid → 그대로 되돌린다. 수술 전부터 orphan이던 줄이다
- 대상 수술의 백업 파일이 없음 → 되돌리기에 쓰지 않으므로 중단하지 않는다
- 수술 뒤에 덧붙은 기록 → 그대로 둔다. dry-run과 `--commit` 모두 나머지 줄이 모두 남는다는 것과 `laterRecordCount`를 알린다
- `--commit` 없이 실행 (dry-run) → 계획만 출력. 자기 백업·파일 교체·로그 추가 어느 것도 하지 않음
- `--commit`으로 실행했으나 쓰기 권한 없음 → 종료 코드 2. 자기 백업 생성 전 단계에서 권한을 먼저 확인해, 백업만 만들고 복원에 실패하는 중간 상태를 피한다 (`reattach` Spec과 동일 원칙)
- `--commit`으로 실행했으나 다른 프로세스가 대상 파일을 쓰기로 열고 있거나 `lsof`로 확인할 수 없음 → 종료 코드 2(`FILE_NOT_WRITABLE`), 자기 백업 생성 전에 중단한다 (`reattach` Spec과 동일 원칙·이유)
- `--commit` 적용 뒤 복원된 파일·`.surgery.log`·직전 백업은 지금 세션 파일의 권한 모드를 유지한다. 이유는 `reattach` Spec과 같다
- 되돌리기 직전 자기 백업의 타임스탬프가 기존 백업과 충돌 (같은 초 안에 재시도) → `reattach` Spec의 백업 파일명 충돌 규칙(일련번호 부여, 기존 백업 미덮어씀)을 그대로 따른다
- 교체하기 전에 임시 파일의 크기, 줄 수, 모든 노드의 부모가 계획과 같은지 확인한다. 다르거나, 실행을 시작한 뒤 세션 파일의 크기·수정 시각이 바뀌었으면 임시 파일과 방금 만든 직전 백업을 치우고 종료 코드 2(`FILE_NOT_WRITABLE`). 세션 파일이 실행 전보다 작아졌으면 그 백업은 남긴다. 이 확인과 `rename` 사이의 짧은 틈에 덧붙은 줄은 막지 못한다

## 성능 요구사항

- 수술 로그 파싱은 append-only 텍스트 파일을 순차로 읽는 것이므로, 실사용 규모(수십~수백 건)에서 1초 이내에 끝나야 한다
- 되돌린 파일 쓰기는 원본 파일 크기에 비례한다. 성능 기준선은 `reattach` Spec의 `--commit` 기준([20260901-2309-reattach-command.spec.md](20260901-2309-reattach-command.spec.md#성능-요구사항))과 동일 — 829MB 파일 기준 수십 초를 넘지 않아야 한다
- 교체 전 검증은 `inspect`의 인덱싱 시간과 동일 기준을 따른다(2.5초 이내, [20260901-1337-inspect-command.spec.md](20260901-1337-inspect-command.spec.md#성능-요구사항))

## Out of Scope

- 특정 uuid 하나의 재연결만 선택적으로 되돌리기 (PRD Non-Goals, Design "고려한 대안 & 기각 이유" 대안2)
- 되돌린 뒤 다시 잇기를 자동으로 재시도하는 기능 (PRD Non-Goals)
- 기록을 만든 적 없는 임의 지점으로 되돌리기 — 수술 로그가 남은 연결만 되돌린다 (PRD Non-Goals)
- 되돌리기를 다시 되돌리는 재귀적 처리 (`--to`가 이미 되돌려진 구간을 가리킬 때는 대상에서 제외할 뿐, 그 자체를 자동으로 재구성하지 않는다)
- 오래된 백업 파일 자동 정리 (Design "향후 확장 고려사항")
- 여러 파일에 걸친 되돌리기 — `inspect` Spec Out of Scope와 동일 이유로 단일 파일 대상만 다룬다
