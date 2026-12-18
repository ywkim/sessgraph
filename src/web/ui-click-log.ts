/**
 * 화면 클릭 기록. 사람이 누른 클릭마다 대상 종류와 반응 유무를 서버의
 * `/api/ui-event`로 보낸다 (Spec "검색 기록"의 `ui`). 글자·검색어·세션 이름·id는
 * 보내지 않는다. 서버가 파일에 쓰므로 이 스코프는 읽기만 한다 (ADR-0003, `/api/search/feedback`과 같은 GET).
 */
import {
  MAX_MS_SINCE_LIST,
  MAX_ROW_INDEX,
  uiClickParams,
  type UiClickEvent,
  type UiTarget,
} from "../core/ui-events.js";

/** 클릭 뒤 이 시간 안에 주소 해시나 문서가 바뀌면 반응이 있던 것으로 본다 */
export const REACTION_WINDOW_MS = 400;

const TARGET_SELECTORS: readonly (readonly [
  Exclude<UiTarget, "other">,
  string,
])[] = [
  ["session-item", ".session-item"],
  ["session-filter", ".session-filter"],
  ["search-heading", ".search-heading"],
  ["search-match", ".search-match-row"],
  ["search-feedback", ".feedback-btn"],
];

/** `classifyTarget`이 보는 요소의 최소 모양(시험에서 DOM 없이 흉내 낸다) */
export interface ClickableLike {
  matches(selector: string): boolean;
  readonly parentElement: ClickableLike | null;
}

/**
 * 클릭한 요소에서 조상 방향으로 올라가며 가장 가까운 알려진 영역의 종류를 고른다.
 * 일치 줄(`.search-match-row`) 안에 "이게 답" 버튼(`.feedback-btn`)이 나란히 있어,
 * 선택자 순서로 고르면 버튼 클릭이 일치 줄로 기록된다. 어디에도 안 맞으면 `other`.
 */
export function classifyTarget(start: ClickableLike | null): UiTarget {
  for (let el = start; el !== null; el = el.parentElement) {
    for (const [target, selector] of TARGET_SELECTORS) {
      if (el.matches(selector)) return target;
    }
  }
  return "other";
}

/**
 * 시험·자동 조작과 사람을 가르는 `source`. 주소에 `?source=llm`이 있으면 LLM이
 * 화면을 조작하는 것이다(관례). 자동 조작 브라우저(`navigator.webdriver`)는
 * 보조 신호일 뿐이다. 이 둘을 다 빠뜨린 조작은 사람 줄로 들어간다.
 */
export function uiEventSource(
  search: string,
  webdriver: boolean | undefined,
): "llm" | null {
  if (new URLSearchParams(search).get("source") === "llm") return "llm";
  return webdriver === true ? "llm" : null;
}

function clamp(value: number, max: number): number {
  return Math.min(max, Math.max(0, Math.round(value)));
}

/** 화면 기록 한 줄을 서버로 보낸다. 화면을 떠나는 중에도 가도록 `keepalive`로 보낸다 */
export function sendUiEvent(
  params: URLSearchParams,
  source: "llm" | null,
): void {
  if (source !== null) params.set("source", source);
  fetch(`/api/ui-event?${params.toString()}`, { keepalive: true }).catch(
    () => {},
  );
}

/**
 * 문서 전체에 클릭 감시를 하나 건다. 캡처 단계에서 받아 대상 처리기가 바꾸기 전에
 * 관찰을 시작한다. 사람이 직접 만든 이벤트(`isTrusted`)만 센다.
 * `listShownAt`은 세션 목록이 그려진 시각(`performance.now()`)이고 목록 화면이
 * 아니면 null이다.
 */
export function installClickLog(
  doc: Document,
  win: Window,
  listShownAt: () => number | null,
): void {
  doc.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted) return;
      const start = e.target instanceof Element ? e.target : null;
      const closest = (selector: string): Element | null =>
        start?.closest(selector) ?? null;
      const target = classifyTarget(start);

      let item: UiClickEvent | null = null;
      if (target === "session-item") {
        const row = closest(".session-item");
        const shownAt = listShownAt();
        if (row === null || shownAt === null) return;
        const visible = Array.from(row.parentElement?.children ?? []).filter(
          (child) =>
            child.classList.contains("session-item") &&
            !(child as HTMLElement).hidden,
        );
        const rowIndex = visible.indexOf(row);
        if (rowIndex < 0) return;
        item = {
          type: "click",
          target,
          reacted: false,
          rowIndex: Math.min(rowIndex, MAX_ROW_INDEX),
          filtered:
            (doc.querySelector<HTMLInputElement>(".session-filter")?.value ??
              "") !== "",
          msSinceList: clamp(performance.now() - shownAt, MAX_MS_SINCE_LIST),
        };
      }

      const hash = win.location.hash;
      let mutated = false;
      const observer = new MutationObserver(() => {
        mutated = true;
      });
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      win.setTimeout(() => {
        observer.disconnect();
        const reacted = mutated || win.location.hash !== hash;
        const event: UiClickEvent =
          item === null || item.target !== "session-item"
            ? {
                type: "click",
                target: target as Exclude<UiTarget, "session-item">,
                reacted,
              }
            : { ...item, reacted };
        sendUiEvent(
          uiClickParams(event),
          uiEventSource(win.location.search, win.navigator.webdriver),
        );
      }, REACTION_WINDOW_MS);
    },
    true,
  );
}
