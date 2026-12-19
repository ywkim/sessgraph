/**
 * 화면 기록(`ui`) — 화면과 서버가 같은 열거·상한·검증을 쓴다
 * (docs/spec/20261015-1821-search-index.spec.md "검색 기록").
 *
 * 클릭(`click`)과 세션 목록을 떠남(`leave`) 두 종류다. 글자·검색어·세션 이름·id는
 * 담지 않는다. 대상 종류(열거), 불리언, 상한이 있는 숫자만 오간다.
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

/**
 * 세션 목록 화면을 떠남. 클릭 없이 스크롤만 하고 떠난 열람을 재려는 줄이다.
 *
 * 순서는 `rowIndex`와 같은 기준이다(필터로 가려진 항목을 뺀 보이는 항목 중 0부터).
 * `initialMaxRow`는 목록이 그려진 직후 창에 걸친 가장 깊은 항목, `maxRow`는 떠날
 * 때까지 창에 걸친 가장 깊은 항목이다. 둘이 같으면 첫 화면 아래로 내려가지 않았다.
 * `filtered`는 그 열람 동안 필터 입력이 한 번이라도 비어 있지 않았는지,
 * `msOnList`는 목록이 그려진 뒤 떠날 때까지 ms(창이 가려진 시간 포함)다.
 */
export type UiLeaveEnd = "open" | "hide";

export interface UiLeaveEvent {
  readonly type: "leave";
  readonly initialMaxRow: number;
  readonly maxRow: number;
  readonly filtered: boolean;
  readonly msOnList: number;
  /** 세션을 열며 목록이 바뀌었으면 `open`, 창이 가려져 보냈으면 `hide`. 모르면 없다 */
  readonly end?: UiLeaveEnd;
}

export type UiEvent = UiClickEvent | UiLeaveEvent;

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

export type ParsedUiLeave =
  | { readonly ok: true; readonly event: UiLeaveEvent }
  | { readonly ok: false; readonly error: string };

/** `leave`에 오면 안 되는 클릭 전용 값 */
const CLICK_ONLY = ["target", "reacted", "rowIndex", "msSinceList"] as const;

/** `leave` 질의를 읽어 검증한다. 값이 모자라거나, 클릭 전용 값이 남거나, 상한·순서를 벗어나면 거부한다 */
export function parseUiLeave(
  get: (name: string) => string | null,
): ParsedUiLeave {
  if (get("type") !== "leave") {
    return { ok: false, error: "type은 leave여야 합니다" };
  }
  if (CLICK_ONLY.some((name) => get(name) !== null)) {
    return {
      ok: false,
      error: `${CLICK_ONLY.join("·")}는 click에만 있습니다`,
    };
  }
  const initialMaxRow = bounded(get("initialMaxRow"), MAX_ROW_INDEX);
  const maxRow = bounded(get("maxRow"), MAX_ROW_INDEX);
  const filtered = flag(get("filtered"));
  const msOnList = bounded(get("msOnList"), MAX_MS_SINCE_LIST);
  if (
    initialMaxRow === null ||
    maxRow === null ||
    filtered === null ||
    msOnList === null
  ) {
    return {
      ok: false,
      error: `leave는 initialMaxRow·maxRow(0~${MAX_ROW_INDEX}), filtered(0|1), msOnList(0~${MAX_MS_SINCE_LIST})가 모두 있어야 합니다`,
    };
  }
  if (maxRow < initialMaxRow) {
    return {
      ok: false,
      error: "maxRow는 initialMaxRow보다 작을 수 없습니다",
    };
  }
  const endValue = get("end");
  if (endValue !== null && endValue !== "open" && endValue !== "hide") {
    return { ok: false, error: "end는 open 또는 hide여야 합니다" };
  }
  return {
    ok: true,
    event: {
      type: "leave",
      initialMaxRow,
      maxRow,
      filtered,
      msOnList,
      ...(endValue === null ? {} : { end: endValue }),
    },
  };
}

export type ParsedUiEvent =
  | { readonly ok: true; readonly event: UiEvent }
  | { readonly ok: false; readonly error: string };

/** `type`에 따라 클릭 또는 떠남으로 읽는다. 다른 `type`은 거부한다 */
export function parseUiEvent(
  get: (name: string) => string | null,
): ParsedUiEvent {
  const type = get("type");
  if (type === "click") return parseUiClick(get);
  if (type === "leave") return parseUiLeave(get);
  return { ok: false, error: "type은 click 또는 leave여야 합니다" };
}

/** 화면이 보낼 `leave` 질의 문자열 (`source`는 호출하는 쪽이 따로 붙인다) */
export function uiLeaveParams(event: UiLeaveEvent): URLSearchParams {
  const params = new URLSearchParams({
    type: event.type,
    initialMaxRow: String(event.initialMaxRow),
    maxRow: String(event.maxRow),
    filtered: event.filtered ? "1" : "0",
    msOnList: String(event.msOnList),
  });
  if (event.end !== undefined) params.set("end", event.end);
  return params;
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
