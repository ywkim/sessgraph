/**
 * 전 세션 검색 결과 화면을 떠남 기록. 결과가 그려진 뒤 창에 걸친 가장 깊은 결과
 * 묶음의 순서를 재 두었다가, 결과가 다른 검색으로 바뀌거나 세션을 열며 화면이 바뀌거나
 * 창이 가려질 때 서버의 `/api/ui-event`로 한 줄 보낸다(Spec "검색 기록"의 `ui`
 * `search-leave`). 아무것도 누르지 않고 떠난 검색이 첫 화면만 보고 끝난 것인지 아래로
 * 내려가며 찾다 끝난 것인지를 재려는 것이다. 글자·검색어·세션 이름·id는 보내지 않고,
 * 검색 줄과 잇는 `searchId`만 싣는다.
 */
import {
  MAX_GROUP_COUNT,
  MAX_MS_SINCE_LIST,
  uiSearchLeaveParams,
  type UiSearchLeaveEnd,
  type UiSearchLeaveEvent,
} from "../core/ui-events.js";
import { deepestVisibleRow } from "./list-leave-log.js";
import { sendUiEvent, uiEventSource } from "./ui-click-log.js";

/** 결과 화면 한 번의 열람. 검색 결과가 다시 그려지면 새로 시작한다 */
export interface ResultsVisit {
  readonly searchId: string;
  /** 결과가 그려진 시각(`performance.now()`) */
  readonly shownAt: number;
  /** 그려진 결과 묶음 수 */
  readonly groups: number;
  /** 그려진 직후 창에 걸친 가장 깊은 묶음의 순서 */
  readonly initialMaxGroup: number;
  readonly maxGroup: number;
}

function clampGroup(groups: number, group: number): number {
  return Math.min(Math.max(0, group), groups - 1);
}

/**
 * 첫 화면에 묶음이 하나도 걸치지 않았으면(결과 위 안내가 길어 첫 묶음이 창 아래로
 * 밀린 경우) `group`이 -1이고 0으로 센다. 첫 묶음조차 못 본 열람이 "내려가지 않음"으로
 * 읽히는 쪽이라 하한이다.
 */
export function startResultsVisit(
  searchId: string,
  shownAt: number,
  groups: number,
  group: number,
): ResultsVisit {
  const count = Math.min(Math.max(1, groups), MAX_GROUP_COUNT);
  const initialMaxGroup = clampGroup(count, group);
  return {
    searchId,
    shownAt,
    groups: count,
    initialMaxGroup,
    maxGroup: initialMaxGroup,
  };
}

/** 더 깊은 묶음이 창에 걸쳤으면 올린다. 얕아지는 일은 없다 */
export function withGroup(visit: ResultsVisit, group: number): ResultsVisit {
  const maxGroup = Math.max(visit.maxGroup, clampGroup(visit.groups, group));
  return maxGroup === visit.maxGroup ? visit : { ...visit, maxGroup };
}

export function searchLeaveEvent(
  visit: ResultsVisit,
  now: number,
  end: UiSearchLeaveEnd,
): UiSearchLeaveEvent {
  return {
    type: "search-leave",
    searchId: visit.searchId,
    initialMaxGroup: visit.initialMaxGroup,
    maxGroup: visit.maxGroup,
    groups: visit.groups,
    msShown: Math.min(
      MAX_MS_SINCE_LIST,
      Math.max(0, Math.round(now - visit.shownAt)),
    ),
    end,
  };
}

export interface SearchLeaveLog {
  /** 전 세션 검색 결과를 다 그린 직후에 부른다. 앞 열람이 남아 있으면 `requery`로 끝낸다 */
  shown(searchId: string, shownAt: number): void;
  /**
   * 결과 화면이 끝날 때 부른다: 다른 검색으로 바뀌거나 지워질 때 `requery`, 세션을
   * 열며 화면이 바뀔 때 `open`. 열람 중이 아니면 아무 일도 없다.
   */
  ended(end: Exclude<UiSearchLeaveEnd, "hide">): void;
}

/**
 * 스크롤·창 크기를 지켜보며 결과 열람 하나를 잰다. 창이 가려지거나 문서를 떠날 때는
 * 열람을 끝내지 않고 지금까지의 값을 보낸다(돌아와 이어 볼 수 있다). 그래서 한 열람에
 * 여러 줄이 날 수 있고, `searchId`가 같은 줄 중 `msShown`이 가장 큰 줄이 그 열람의 값이다.
 */
export function installSearchLeaveLog(
  doc: Document,
  win: Window,
  resultsEl: HTMLElement,
): SearchLeaveLog {
  let visit: ResultsVisit | null = null;
  let measureQueued = false;
  /** 창이 가려져 이미 보냈다. 다시 보일 때까지 같은 값을 또 보내지 않는다 */
  let sentWhileHidden = false;

  const groupEls = (): HTMLElement[] =>
    Array.from(
      resultsEl.querySelectorAll<HTMLElement>(":scope > .search-result"),
    );

  const measure = (): number => {
    const groups = groupEls();
    return deepestVisibleRow(
      groups.length,
      (index) => groups[index]!.getBoundingClientRect().top,
      win.innerHeight,
    );
  };

  const queueMeasure = (): void => {
    if (visit === null || measureQueued) return;
    measureQueued = true;
    win.requestAnimationFrame(() => {
      measureQueued = false;
      if (visit !== null) visit = withGroup(visit, measure());
    });
  };

  const send = (end: UiSearchLeaveEnd): void => {
    if (visit === null) return;
    sendUiEvent(
      uiSearchLeaveParams(
        searchLeaveEvent(withGroup(visit, measure()), performance.now(), end),
      ),
      uiEventSource(win.location.search, win.navigator.webdriver),
    );
  };

  const sendOnHide = (): void => {
    // 열람이 없을 때 켜 두면 가려진 채 그려진 결과가 닫힐 때 줄이 나가지 않는다
    if (visit === null || sentWhileHidden) return;
    sentWhileHidden = true;
    send("hide");
  };

  doc.addEventListener("scroll", queueMeasure, {
    capture: true,
    passive: true,
  });
  win.addEventListener("resize", queueMeasure, { passive: true });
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
    shown(searchId, shownAt) {
      if (visit !== null) {
        send("requery");
        visit = null;
      }
      const count = groupEls().length;
      if (count === 0) return;
      visit = startResultsVisit(searchId, shownAt, count, measure());
      // 새 열람은 아직 한 줄도 보내지 않았다
      sentWhileHidden = false;
    },
    ended(end) {
      send(end);
      visit = null;
    },
  };
}
