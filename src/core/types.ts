/**
 * Claude Code 세션 JSONL 레코드의 타입 정의 — 이 프로젝트의 스키마 단일 진실.
 *
 * ⚠️ 이 필드들은 공식 문서가 "internal, changes between versions"로 명시한
 * 비공개 스키마다 (https://code.claude.com/docs/en/sessions.md).
 * 전부 리버스엔지니어링 결과이며 Claude Code 업데이트로 깨질 수 있다.
 * 필드를 추가할 때는 그 필드가 사라졌을 때의 동작도 함께 정의한다.
 */

import type { SearchTier } from "./search-text.js";

/**
 * 관측된 레코드 타입. 이 목록에 없는 값이 나와도 파싱은 실패하지 않되,
 * 스키마 변경 신호로 보고한다.
 */
export type RecordType =
  | "user"
  | "assistant"
  | "system"
  | "progress"
  | "attachment"
  | "file-history-snapshot"
  | "queue-operation"
  | "custom-title"
  | "ai-title"
  | "agent-name"
  | "last-prompt"
  | "bridge-session"
  | "permission-mode"
  | "mode";

/** 체인이 끊기는 지점을 표시하는 `system` 레코드의 subtype. */
export const COMPACT_BOUNDARY = "compact_boundary";

/**
 * JSONL 한 줄에서 이 도구가 읽는 필드.
 *
 * `uuid`가 없는 레코드가 존재한다 (메타데이터성 레코드 — `custom-title`,
 * `file-history-snapshot` 등). 이들은 그래프에 참여하지 않는다.
 */
export interface SessionRecord {
  readonly uuid?: string;
  /** `null`이면 조각의 시작점. 컴팩트 경계 레코드가 대표적이다. */
  readonly parentUuid?: string | null;
  readonly type?: string;
  readonly subtype?: string;
  readonly timestamp?: string;
  readonly sessionId?: string;
  /**
   * `compact_boundary` 레코드가 이어야 할 부모를 이미 담고 있는 필드다
   * (ADR-0005). `parentUuid`와 마찬가지로 없을 수 있으므로 옵셔널이다.
   */
  readonly logicalParentUuid?: string | null;
}

/**
 * 인덱스 항목 — 본문을 담지 않는다.
 *
 * 세션 파일은 노드 수에 비해 본문이 압도적으로 크다. 본문이 필요하면
 * `byteOffset`으로 seek해서 그때 읽는다 (src/core/CLAUDE.md 참고).
 */
export interface NodeIndex {
  readonly uuid: string;
  readonly parentUuid: string | null;
  readonly type: string;
  readonly subtype: string | null;
  readonly timestamp: string | null;
  readonly lineNo: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  /** 레코드의 `isSidechain` 필드. 없으면 `false` (docs/spec/20260906-1400-segment-branch-view.spec.md). */
  readonly isSidechain: boolean;
  /** `content[0]`이 `tool_result` 블록이면 `true`. 도구 병렬 호출 분기를 걸러내는 데만 쓴다. */
  readonly isToolResultShape: boolean;
}

/**
 * 같은 uuid가 여러 번 출현할 때 어느 것을 채택할지 결정하는 정책.
 *
 * ⚠️ 정책마다 결과가 달라진다. 실측에서 세 정책이 같은 파일에 대해
 * 서로 다른 root/orphan 수를 냈고, 그중 하나는 끊긴 노드가 있는데도
 * `orphans: 0`을 보고했다 (docs/adr/ADR-0004).
 *
 * 따라서 이 값을 구현자가 즉흥적으로 고르지 않는다 — Spec 문서에
 * 명문화된 정책만 사용하고, 정책이 없는 케이스는 보고한다.
 *
 * 기본값은 `prefer-parent`다 (`inspect` Spec) — orphan을 과소보고하지 않는
 * 정책이 가장 안전하다. ADR-0004 실측에서 `last-wins`는 끊긴 노드가 있어도
 * `orphans: 0`을 보고했다.
 */
export type DuplicatePolicy = "first-wins" | "last-wins" | "prefer-parent";

/** 정책으로 해소되지 않은 중복 — 숨기지 않고 결과에 포함해 보고한다. */
export interface UnresolvedDuplicate {
  readonly uuid: string;
  readonly conflictingParents: readonly (string | null)[];
  readonly lineNos: readonly number[];
}

/* ── inspect (docs/spec/20260901-1337-inspect-command.spec.md) ────────────── */

/**
 * 컴팩트 경계로 나뉜 하나의 조각.
 *
 * orphan은 세그먼트 root가 되지 않는다 — root는 `parentUuid`가 `null`인 노드이고,
 * orphan은 존재하지 않는 부모를 가리키는 노드다.
 */
export interface Segment {
  readonly rootUuid: string;
  readonly leafUuid: string;
  readonly nodeCount: number;
  readonly startTimestamp: string | null;
  readonly endTimestamp: string | null;
  /** root 레코드의 subtype. `compact_boundary`가 아니면 세션의 진짜 시작점. */
  readonly rootSubtype: string | null;
  /**
   * root가 `compact_boundary`일 때, 그 레코드의 `logicalParentUuid` 값.
   * rootSubtype이 `compact_boundary`가 아니거나 레코드에 `logicalParentUuid`가
   * 없으면 `null` (ADR-0005).
   */
  readonly rootLogicalParentUuid: string | null;
}

/** 부모 uuid를 가리키지만 그 부모가 파일에 없는 노드. */
export interface OrphanNode {
  readonly uuid: string;
  readonly missingParentUuid: string;
  readonly lineNo: number;
  readonly type: string;
}

/**
 * 인덱싱 결과 — `inspect`, `verify`, `serve`가 공유하는 하나의 계산 결과.
 *
 * 각 명령이 자기 순회를 새로 구현하지 않는다. 같은 파일에 대해 두 명령이
 * 다른 답을 내는 것을 구조적으로 막기 위해서다 (ADR-0004).
 */
export interface IndexResult {
  readonly totalLines: number;
  readonly recordsWithUuid: number;
  readonly nodeCount: number;
  readonly segments: readonly Segment[];
  readonly orphans: readonly OrphanNode[];
  readonly unresolvedDuplicates: readonly UnresolvedDuplicate[];
  /** 올바른 JSON이 아니어서 건너뛴 줄 번호. 비어있지 않으면 리포트에 노출한다. */
  readonly malformedLines: readonly number[];
  readonly durationMs: number;
}

/* ── verify (docs/spec/20260902-0411-verify-command.spec.md) ──────────────── */

export interface VerifyResult {
  readonly targetUuid: string;
  readonly segment: Segment;
  /** `segment.rootSubtype === COMPACT_BOUNDARY`일 때 true — 아직 그 이전과 끊긴 상태. */
  readonly stillDisconnectedAtRoot: boolean;
}

/* ── reattach (docs/spec/20260901-2309-reattach-command.spec.md) ──────────── */

export interface ReattachPlan {
  readonly targetUuid: string;
  readonly previousParent: string | null;
  readonly newParent: string;
  readonly reason: string;
  /** 재연결 전, targetUuid가 속한 세그먼트의 노드 수 */
  readonly beforeChainLength: number;
  /** 재연결 후 예상되는 병합 세그먼트의 노드 수 */
  readonly afterChainLength: number;
}

export interface ReattachResult {
  readonly plan: ReattachPlan;
  readonly committed: boolean;
  /** `committed === true`일 때만 존재 */
  readonly backupPath?: string;
  readonly surgeryLogPath?: string;
}

/* ── revert (docs/spec/20260902-0411-revert-command.spec.md) ──────────────── */

/** `{세션}.surgery.log`의 한 줄. append-only. */
export interface SurgeryLogEntry {
  readonly timestamp: string;
  readonly kind: "reattach" | "revert";
  readonly targetUuid?: string;
  readonly previousParent?: string | null;
  readonly newParent?: string;
  /** kind가 `revert`일 때, 되돌린 대상 항목들의 timestamp */
  readonly revertedEntries?: readonly string[];
  readonly reason: string;
  readonly backupPath: string;
}

export interface ParentRestore {
  readonly uuid: string;
  readonly from: string;
  readonly to: string | null;
}

export interface RevertPlan {
  readonly targetEntries: readonly SurgeryLogEntry[];
  /** 줄마다 한 번에 바꿀 부모. 같은 줄을 여러 번 수술했으면 가장 이른 수술 전 값이다 */
  readonly restores: readonly ParentRestore[];
  /** 첫 대상 수술 뒤 시각을 가진 대화 기록 수. uuid나 시각이 없는 줄은 세지 않지만 그대로 남는다 */
  readonly laterRecordCount: number;
  readonly expectedChainLength: number;
}

export interface RevertResult {
  readonly plan: RevertPlan;
  readonly committed: boolean;
  readonly preRevertBackupPath?: string;
  readonly surgeryLogPath?: string;
}

/* ── 기계 판독 출력 (docs/spec/20260903-1218-machine-readable-output.spec.md) ── */

/** 실패 사유를 문자열 코드로 구분한다 — 메시지 문구를 분기 근거로 쓰지 않는다. */
export type ErrorCode =
  | "UNKNOWN_COMMAND"
  | "MISSING_ARGUMENT"
  | "UNKNOWN_ARGUMENT"
  | "FILE_NOT_FOUND"
  | "FILE_NOT_WRITABLE"
  | "TARGET_NOT_FOUND"
  | "PARENT_NOT_FOUND"
  | "AMBIGUOUS_DUPLICATE"
  | "CYCLE_DETECTED"
  | "NOT_REATTACHABLE"
  | "EMPTY_REASON"
  | "SCHEMA_DRIFT";

export type WarningCode = "KEYS_DROPPED";

export interface CommandWarning {
  readonly code: WarningCode;
  readonly message: string;
}

export interface CommandError {
  readonly code: ErrorCode;
  /** 사람용 한국어 메시지. 분기 근거로 쓰지 않는다 */
  readonly message: string;
  /** 실행 가능한 명령 문자열. 없으면 빈 배열 */
  readonly nextActions: readonly string[];
}

/**
 * 모든 명령이 `--json`에서 공유하는 최상위 형태.
 * `ok === true` ⟺ `error === null` ⟺ `result !== null` (Spec "불변식").
 */
export interface CommandEnvelope<T> {
  readonly ok: boolean;
  readonly command: string | null;
  readonly result: T | null;
  readonly error: CommandError | null;
  readonly warnings: readonly CommandWarning[];
}

/** `schema` 명령이 광고하는 명령 하나의 인터페이스 기술. */
export interface PositionalDescriptor {
  readonly name: string;
  readonly required: boolean;
  readonly description: string;
  /** true면 이 위치 인자를 하나 이상 받는다 (마지막 위치 인자에만 허용) */
  readonly variadic?: boolean;
}

export interface OptionDescriptor {
  readonly name: string;
  readonly type: "string" | "boolean";
  readonly required: boolean;
  readonly default: string | boolean | null;
  readonly description: string;
}

export interface CommandDescriptor {
  readonly name: string;
  readonly summary: string;
  /** true면 세션 파일을 수정할 수 있다 (--commit 동반 시) */
  readonly writes: boolean;
  readonly positionals: readonly PositionalDescriptor[];
  readonly options: readonly OptionDescriptor[];
  readonly example: string;
}

/** `schema` 명령의 결과. `src/cli/registry.ts`의 단일 정의에서 파생된다. */
export interface CliSchema {
  readonly tool: "sessgraph";
  /** 이 규약 자체의 판 번호. 봉투나 코드 열거가 비호환으로 바뀌면 올린다 */
  readonly schemaVersion: 1;
  readonly commands: readonly CommandDescriptor[];
  readonly exitCodes: readonly { code: 0 | 1 | 2; meaning: string }[];
  readonly errorCodes: readonly ErrorCode[];
  readonly warningCodes: readonly WarningCode[];
}

/* ── serve (docs/spec/20260902-0420-serve-command.spec.md) ────────────────── */

/**
 * `suggestedReattachCommand`의 `--parent` 값을 어디서 가져왔는지.
 *
 * `recorded`는 `compact_boundary` 레코드에 기록된 `logicalParentUuid`,
 * `inferred`는 그 값이 없어 직전 세그먼트의 leaf로 추정한 값이다. "직전
 * leaf" 단독 가정은 실측 두 파일에서 각각 44%, 9.5% 틀렸으므로
 * (ADR-0005) 화면이 둘을 구분해 표시해야 한다
 * (docs/spec/20260902-0420-serve-command.spec.md "데이터 모델").
 */
export type SuggestedParentSource = "recorded" | "inferred";

/**
 * `suggestedReattachCommand`와 `suggestedParentSource`는 항상 함께 `null`이거나
 * 함께 non-null인 불변식을 갖는다 (#29/#30 리뷰) — discriminated union으로
 * 표현해 호출부가 `if (detail.suggestedReattachCommand)`로 좁히면 같은 분기
 * 안에서 `suggestedParentSource`도 non-null로 좁혀지게 한다. 이전에는 두
 * 필드가 독립된 `string | null`/`SuggestedParentSource | null`이라 이
 * 관계를 타입 시스템이 몰랐고, 호출부가 `!`로 우회해야 했다.
 */
/**
 * 한 세그먼트 안에서 사용자 재실행/수정으로 갈라진 지점 하나
 * (docs/spec/20260906-1400-segment-branch-view.spec.md).
 */
export interface BranchPoint {
  readonly parentUuid: string;
  /** DFS가 실제로 따라간 자식 — childrenByParent 배열의 마지막 원소 */
  readonly adoptedUuid: string;
  /** 채택되지 않은 나머지 자식 uuid들. 길이 ≥ 1 */
  readonly discardedUuids: readonly string[];
}

/**
 * 노드 하나가 화면의 어느 "레인"(git log --graph의 컬럼에 해당)에
 * 그려져야 하는지 (docs/prd/20260906-1400-segment-branch-view.prd.md
 * "레인 기반 표시"). `computeBranchLanes`가 계산한다.
 */
export interface BranchLane {
  /** 0 = 채택 경로(trunk). 1 이상 = 곁가지 — 컬럼 위치이자 색상 인덱스. */
  readonly lane: number;
  /** 이 노드가 속한 갈래의 식별자. trunk는 "trunk" 고정값. */
  readonly subtreeId: string;
  /** 이 갈래가 갈라져 나온 branch point의 parentUuid. trunk는 null. */
  readonly branchParentUuid: string | null;
  /** 이 갈래 안에서 몇 겹 중첩되었는지. trunk=0. */
  readonly depth: number;
  /** 이 노드가 이 갈래(레인)에서 시간순으로 가장 처음 나온 노드인가 — 분기 시작점. */
  readonly isSubtreeStart: boolean;
  /** 이 노드가 이 갈래에서 시간순으로 가장 마지막 노드인가 — 이 레인이 여기서 끝난다. */
  readonly isSubtreeEnd: boolean;
}

export type SegmentDetail = {
  readonly segment: Segment;
  /** 이 세그먼트에 속한 노드들 (root → leaf 순서). 본문은 포함하지 않는다. */
  readonly nodes: readonly NodeIndex[];
  /** 이 세그먼트 안에서 발견된 실제 분기점 (도구 병렬 호출 노이즈 제외). */
  readonly branches: readonly BranchPoint[];
} & (
  | {
      readonly suggestedReattachCommand: null;
      readonly suggestedParentSource: null;
    }
  | {
      /** root가 compact_boundary일 때 화면에 표시할 재연결 명령어. */
      readonly suggestedReattachCommand: string;
      readonly suggestedParentSource: SuggestedParentSource;
    }
);

export interface NodeBody {
  readonly uuid: string;
  /** 원본 JSONL 한 줄 (파싱하지 않은 그대로) */
  readonly raw: string;
}

/** 목록 제목의 출처. `first-user-message`는 제목이 아니라 시작 질문이다 */
export type TitleSource = "custom-title" | "ai-title" | "first-user-message";

/**
 * `/api/sessions`가 응답하는 목록 항목 하나
 * (docs/design/20260905-0641-multi-session-serve.tdd.md).
 */
export interface SessionSummary {
  /** 절대경로의 sha256 앞 12자(hex). 조회 키 — 어떤 조회에도 label을 쓰지 않는다 */
  readonly id: string;
  /** 사람이 읽는 이름(표시 전용). 중복될 수 있다 */
  readonly label: string;
  readonly status: "unread" | "ready" | "failed";
  /** status가 "failed"일 때만 값을 가진다 */
  readonly failure: string | null;
  /** 파일 앞부분에서 찾은 첫 timestamp. 못 찾았거나 읽지 못한 세션은 null (정렬 시 맨 뒤) */
  readonly firstTimestamp: string | null;
  /** 기본 접힘이 아닌 노드 수. 아직 인덱싱 전이거나 실패한 세션은 null — 목록을 위해 전부 인덱싱하지 않는다 */
  readonly filteredNodeCount: number | null;
  /** 정규화된 제목, 또는 첫 메시지. 없거나 실패한 세션은 null */
  readonly title: string | null;
  /** `title === null` ⇔ `titleSource === null` */
  readonly titleSource: TitleSource | null;
  /** 파일 mtime(ISO 8601). 실패한 세션만 null */
  readonly lastModifiedAt: string | null;
}

/* ── search (docs/spec/20261015-1821-search-index.spec.md) ────────────────── */

/**
 * 매치를 어느 노드에 귀속시켰는지.
 *
 * `unindexed`가 이 설계의 존재 이유다 — 인덱스가 의도적으로 제외한 레코드
 * (unresolvedDuplicates 등) 안의 매치이며, 결과에서 빼지 않는다
 * (Design "매치를 노드에 귀속시키기", ADR-0004).
 */
export type MatchAttribution =
  /** uuid가 인덱스에 있고 어떤 세그먼트에 속한다 */
  | {
      readonly kind: "segment";
      readonly uuid: string;
      readonly segmentRootUuid: string;
      readonly lineNo: number;
    }
  /** uuid가 인덱스에 있으나 어떤 세그먼트에도 속하지 않는다 (orphan 하위) */
  | { readonly kind: "orphan"; readonly uuid: string; readonly lineNo: number }
  /** 줄에 uuid가 있으나 인덱스에 없다 (중복 미해소 등) */
  | { readonly kind: "unindexed"; readonly uuid: string }
  /** 줄에 uuid가 없거나 줄을 해석하지 못했다 */
  | { readonly kind: "none" };

export interface IndexStatus {
  /** 등록된 세션이 모두 한 번 이상 동기화를 마쳤는가 */
  readonly ready: boolean;
  readonly indexedSessions: number;
  readonly totalSessions: number;
  /** 동기화에 실패한 세션 */
  readonly failed: readonly {
    readonly sessionId: string;
    readonly reason: string;
  }[];
  /** 대화 레코드가 있는데 색인할 대화 텍스트가 하나도 없는 세션 (Spec "불변식") */
  readonly suspect: readonly string[];
}

export interface SearchHit {
  readonly tier: SearchTier;
  readonly timestamp: string | null;
  readonly excerpt: string;
  /** 매치가 든 레코드의 uuid. 없으면 null — 조각으로 이동할 수 없다 */
  readonly uuid: string | null;
}

/**
 * 검색 조건 (docs/spec/20261015-1821-search-index.spec.md "검색 조건").
 * 값이 null인 조건은 제한하지 않는다.
 */
export interface SearchFilters {
  /** 이 시각 이상(포함). UTC 밀리초 `Z` 문자열 */
  readonly since: string | null;
  /** 이 시각 미만(미포함). UTC 밀리초 `Z` 문자열 */
  readonly until: string | null;
  /** 이 등급만 */
  readonly tiers: readonly SearchTier[] | null;
}

/** 세션 하나 검색의 매치. 조각 귀속까지 포함한다 */
export interface SearchMatch extends SearchHit {
  readonly attribution: MatchAttribution;
}

export interface SessionHits {
  readonly sessionId: string;
  readonly bestTier: SearchTier;
  readonly latestAt: string | null;
  readonly matchCount: number;
  /** 전 세션 검색은 귀속하지 않는다 — 이동할 때 `/attribution`으로 구한다 (Spec "귀속") */
  readonly matches: readonly SearchHit[];
}

/** 0건인 검색에서 낱말 하나(`term`)를 빼면(`query`) 걸리는 세션의 수 */
export interface RelaxedSearch {
  readonly term: string;
  readonly query: string;
  readonly sessionCount: number;
}

/** `/api/search/relaxed` */
export interface RelaxedResponse {
  readonly query: string;
  /** 낱말 하나를 뺀 검색이 걸리는 세션 수(많은 순). 낱말이 2~6개가 아니거나 걸리는 것이 없으면 빈 배열 */
  readonly relaxed: readonly RelaxedSearch[];
  readonly durationMs: number;
}

/** `/api/search` */
export interface SearchResponse {
  readonly query: string;
  /** 이 검색의 식별자. 화면이 `open`·`answer`·`notfound` 기록을 이 검색에 잇는 데 쓴다 */
  readonly searchId: string;
  readonly index: IndexStatus;
  readonly sessions: readonly SessionHits[];
  /** 매치가 있는 세션이 50개를 넘어 잘렸으면 true */
  readonly truncatedSessions: boolean;
  readonly durationMs: number;
}

/** `/api/search/excluded` */
export interface ExcludedResponse {
  readonly query: string;
  /** 종류 조건 때문에 빠진 매치의 수. 종류 조건이 없으면 0 */
  readonly excludedMatchCount: number;
  readonly durationMs: number;
}

/** `/api/session/:id/search` */
export interface SessionSearchResponse {
  readonly query: string;
  readonly index: IndexStatus;
  readonly matchCount: number;
  readonly matches: readonly SearchMatch[];
  /** `matchCount > matches.length` */
  readonly truncated: boolean;
  /** 종류 조건 때문에 빠진 매치의 수. 종류 조건이 없으면 0 */
  readonly excludedMatchCount: number;
  readonly durationMs: number;
}
