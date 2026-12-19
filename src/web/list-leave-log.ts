/**
 * 세션 목록을 떠남 기록. 목록이 그려진 뒤 창에 걸친 가장 깊은 항목의 순서를 재 두었다가,
 * 목록 화면을 떠나거나 창이 가려질 때 서버의 `/api/ui-event`로 한 줄 보낸다
 * (Spec "검색 기록"의 `ui` `leave`). 클릭 없이 스크롤만 하고 떠난 열람을 재려는 것이다.
 * 글자·검색어·세션 이름·id는 보내지 않는다.
 */
import {
  MAX_MS_SINCE_LIST,
  MAX_ROW_INDEX,
  uiLeaveParams,
  type UiLeaveEnd,
  type UiLeaveEvent,
} from "../core/ui-events.js";
import { sendUiEvent, uiEventSource } from "./ui-click-log.js";

/** 목록 화면 한 번의 열람. 목록이 다시 그려지면 새로 시작한다 */
export interface ListVisit {
  /** 목록이 그려진 시각(`performance.now()`) */
  readonly shownAt: number;
  /** 그려진 직후 창에 걸친 가장 깊은 항목의 순서 */
  readonly initialMaxRow: number;
  readonly maxRow: number;
  readonly filtered: boolean;
}

/**
 * 위에서 아래로 놓인 항목 `count`개 중 위쪽 끝이 창 아래 끝보다 위에 있는(창에 걸친)
 * 가장 깊은 항목의 순서. 하나도 없으면 -1. 항목의 위쪽 끝은 순서대로 커지므로
 * 이분 탐색으로 찾아, 항목이 천 개를 넘어도 위치 조회는 열 번 남짓이다.
 */
export function deepestVisibleRow(
  count: number,
  topOf: (index: number) => number,
  viewportBottom: number,
): number {
  let low = 0;
  let high = count - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (topOf(mid) < viewportBottom) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

export function startVisit(shownAt: number, row: number): ListVisit {
  const initialMaxRow = Math.min(Math.max(0, row), MAX_ROW_INDEX);
  return { shownAt, initialMaxRow, maxRow: initialMaxRow, filtered: false };
}

/** 더 깊은 항목이 창에 걸쳤으면 올린다. 얕아지는 일은 없다 */
export function withRow(visit: ListVisit, row: number): ListVisit {
  const maxRow = Math.min(Math.max(visit.maxRow, row), MAX_ROW_INDEX);
  return maxRow === visit.maxRow ? visit : { ...visit, maxRow };
}

export function withFilterInput(visit: ListVisit, value: string): ListVisit {
  return visit.filtered || value === "" ? visit : { ...visit, filtered: true };
}

export function leaveEvent(
  visit: ListVisit,
  now: number,
  end: UiLeaveEnd,
): UiLeaveEvent {
  return {
    type: "leave",
    initialMaxRow: visit.initialMaxRow,
    maxRow: visit.maxRow,
    filtered: visit.filtered,
    msOnList: Math.min(
      MAX_MS_SINCE_LIST,
      Math.max(0, Math.round(now - visit.shownAt)),
    ),
    end,
  };
}

export interface ListLeaveLog {
  /** 목록을 그린 직후에 부른다. `shownAt`은 클릭 기록의 `msSinceList`와 같은 기준 시각이다 */
  shown(shownAt: number): void;
  /** 목록 화면이 다른 화면으로 바뀔 때 부른다. 열람 중이 아니면 아무 일도 없다 */
  left(): void;
}

/**
 * 스크롤·창 크기·필터 입력을 지켜보며 열람 하나를 잰다. 창이 가려지거나 문서를
 * 떠날 때는 열람을 끝내지 않고 지금까지의 값을 보낸다(돌아와 이어 볼 수 있다).
 * 그래서 한 열람에 여러 줄이 날 수 있고, 시작 시각(`at − msOnList`)이 같은 줄 중
 * 마지막 줄이 그 열람의 값이다.
 */
export function installListLeaveLog(doc: Document, win: Window): ListLeaveLog {
  let visit: ListVisit | null = null;
  let measureQueued = false;
  /** 창이 가려져 이미 보냈다. 다시 보일 때까지 같은 값을 또 보내지 않는다 */
  let sentWhileHidden = false;

  const measure = (): number => {
    const rows = Array.from(
      doc.querySelectorAll<HTMLElement>(".session-list > .session-item"),
    ).filter((row) => !row.hidden);
    return deepestVisibleRow(
      rows.length,
      (index) => rows[index]!.getBoundingClientRect().top,
      win.innerHeight,
    );
  };

  const queueMeasure = (): void => {
    if (visit === null || measureQueued) return;
    measureQueued = true;
    win.requestAnimationFrame(() => {
      measureQueued = false;
      if (visit !== null) visit = withRow(visit, measure());
    });
  };

  const send = (end: UiLeaveEnd): void => {
    if (visit === null) return;
    sendUiEvent(
      uiLeaveParams(
        leaveEvent(withRow(visit, measure()), performance.now(), end),
      ),
      uiEventSource(win.location.search, win.navigator.webdriver),
    );
  };

  const sendOnHide = (): void => {
    if (sentWhileHidden) return;
    sentWhileHidden = true;
    send("hide");
  };

  doc.addEventListener("scroll", queueMeasure, {
    capture: true,
    passive: true,
  });
  win.addEventListener("resize", queueMeasure, { passive: true });
  doc.addEventListener(
    "input",
    (e) => {
      const target = e.target;
      if (
        visit !== null &&
        target instanceof HTMLInputElement &&
        target.matches(".session-filter")
      ) {
        visit = withFilterInput(visit, target.value);
      }
    },
    true,
  );
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "hidden") sendOnHide();
    else sentWhileHidden = false;
  });
  // 문서를 떠날 때 visibilitychange가 오지 않는 브라우저를 위한 보조
  win.addEventListener("pagehide", sendOnHide);
  win.addEventListener("pageshow", () => {
    sentWhileHidden = false;
  });

  return {
    shown(shownAt) {
      visit = startVisit(shownAt, measure());
    },
    left() {
      send("open");
      visit = null;
    },
  };
}
