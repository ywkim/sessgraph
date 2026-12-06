/**
 * 화면 클릭 기록(`ui`) — 화면과 서버가 같은 열거·상한·검증을 쓴다
 * (docs/spec/20261015-1821-search-index.spec.md "검색 기록").
 *
 * 글자·검색어·세션 이름·id는 담지 않는다. 대상 종류(열거), 반응 유무(불리언),
 * 숫자 두 개와 불리언 하나만 오간다.
 */

export const UI_TARGETS = [
  "session-item",
  "session-filter",
  "search-heading",
  "search-match",
  "search-feedback",
  "other",
] as const;

export type UiTarget = (typeof UI_TARGETS)[number];

export const MAX_ROW_INDEX = 100_000;
export const MAX_MS_SINCE_LIST = 86_400_000;

/**
 * 클릭 한 번. `reacted`가 거짓이면 클릭 뒤 400ms 안에 주소 해시도 문서도
 * 바뀌지 않았다는 뜻이라 반응이 없던 것이 확실하다. 참은 다른 갱신이 섞일 수 있어
 * 상한이다. `session-filter`·`other`의 `reacted`는 해석하지 않는다.
 *
 * `rowIndex`·`filtered`·`msSinceList`는 `session-item`일 때만 있다: 필터로 가려진
 * 항목을 뺀 보이는 항목 중 순서(0부터), 필터 입력이 비어 있지 않았는지, 목록이
 * 그려진 뒤 클릭까지 걸린 ms.
 */
export type UiClickEvent =
  | {
      readonly type: "click";
      readonly target: "session-item";
      readonly reacted: boolean;
      readonly rowIndex: number;
      readonly filtered: boolean;
      readonly msSinceList: number;
    }
  | {
      readonly type: "click";
      readonly target: Exclude<UiTarget, "session-item">;
      readonly reacted: boolean;
    };

export type ParsedUiClick =
  | { readonly ok: true; readonly event: UiClickEvent }
  | { readonly ok: false; readonly error: string };

function isUiTarget(value: string): value is UiTarget {
  return (UI_TARGETS as readonly string[]).includes(value);
}

function flag(value: string | null): boolean | null {
  if (value === "1") return true;
  if (value === "0") return false;
  return null;
}

function bounded(value: string | null, max: number): number | null {
  if (value === null || !/^\d{1,9}$/.test(value)) return null;
  const n = Number(value);
  return n <= max ? n : null;
}

/** 질의 문자열 값을 읽어 검증한다. 열거·상한을 벗어나거나 모자라거나 남으면 거부한다 */
export function parseUiClick(
  get: (name: string) => string | null,
): ParsedUiClick {
  if (get("type") !== "click") {
    return { ok: false, error: "type은 click만 받습니다" };
  }
  const target = get("target") ?? "";
  if (!isUiTarget(target)) {
    return {
      ok: false,
      error: `target은 ${UI_TARGETS.join(", ")} 중 하나여야 합니다`,
    };
  }
  const reacted = flag(get("reacted"));
  if (reacted === null) {
    return { ok: false, error: "reacted는 0 또는 1이어야 합니다" };
  }
  const rowIndex = get("rowIndex");
  const filtered = get("filtered");
  const msSinceList = get("msSinceList");
  if (target !== "session-item") {
    if (rowIndex !== null || filtered !== null || msSinceList !== null) {
      return {
        ok: false,
        error: "rowIndex·filtered·msSinceList는 session-item에만 있습니다",
      };
    }
    return { ok: true, event: { type: "click", target, reacted } };
  }
  const row = bounded(rowIndex, MAX_ROW_INDEX);
  const filter = flag(filtered);
  const ms = bounded(msSinceList, MAX_MS_SINCE_LIST);
  if (row === null || filter === null || ms === null) {
    return {
      ok: false,
      error: `session-item은 rowIndex(0~${MAX_ROW_INDEX}), filtered(0|1), msSinceList(0~${MAX_MS_SINCE_LIST})가 모두 있어야 합니다`,
    };
  }
  return {
    ok: true,
    event: {
      type: "click",
      target,
      reacted,
      rowIndex: row,
      filtered: filter,
      msSinceList: ms,
    },
  };
}

/** 화면이 보낼 질의 문자열 (`source`는 호출하는 쪽이 따로 붙인다) */
export function uiClickParams(event: UiClickEvent): URLSearchParams {
  const params = new URLSearchParams({
    type: event.type,
    target: event.target,
    reacted: event.reacted ? "1" : "0",
  });
  if (event.target === "session-item") {
    params.set("rowIndex", String(event.rowIndex));
    params.set("filtered", event.filtered ? "1" : "0");
    params.set("msSinceList", String(event.msSinceList));
  }
  return params;
}
