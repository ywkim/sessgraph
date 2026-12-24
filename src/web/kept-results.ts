/**
 * 전 세션 검색 결과를 세션을 여는 동안 보관했다가, 목록으로 돌아오면 같은 DOM 노드를
 * 되돌려 놓는다(Spec "화면"). 결과 칸은 세션 안 검색도 쓰므로 세션 화면에서는 노드를
 * 떼어 둔다. 늦게 온 응답을 버리는 순번도 여기서 센다.
 */
import type { SearchLeaveLog } from "./search-leave-log.js";

export interface ResultsBox<N> {
  readonly childNodes: ArrayLike<N>;
  replaceChildren(...nodes: N[]): void;
}

export function createKeptResults<N>(
  box: ResultsBox<N>,
  leaveLog: Pick<SearchLeaveLog, "ended">,
) {
  let seq = 0;
  let onList = true;
  let kept: N[] = [];
  /** 전 세션 검색의 응답을 기다리는 중 */
  let searching = false;
  /** 전 세션 결과를 세션에서 돌아온 뒤에만 보이는 안내 줄 */
  let note: { hidden: boolean } | null = null;
  let stopCounting: (() => void) | null = null;

  /** 진행 중인 응답을 버린다. "세는 중" 줄은 남기면 "더 없음"과 갈리지 않아 바꿔 적는다 */
  const discard = (): void => {
    seq++;
    stopCounting?.();
    stopCounting = null;
  };

  return {
    /** 검색을 시작한다. 돌려주는 함수는 그 요청이 아직 마지막인지 답한다 */
    begin(): () => boolean {
      // 결과를 지우기 전에 보낸다(바뀌기 직전 결과의 깊이를 한 번 더 잰다)
      leaveLog.ended("requery");
      const mine = ++seq;
      [searching, stopCounting] = [onList, null];
      return () => mine === seq;
    },
    settled(shownNote: { hidden: boolean }): void {
      [searching, note] = [false, shownNote];
    },
    counting(onStop: () => void): void {
      stopCounting = onStop;
    },
    openSession(): void {
      // 떼기 전에 보낸다. 화면에서 빠진 노드는 깊이를 잴 수 없다
      leaveLog.ended("open");
      discard();
      if (onList) {
        kept = searching ? [] : Array.from(box.childNodes);
        if (note) note.hidden = false;
      }
      [onList, searching] = [false, false];
      box.replaceChildren();
    },
    showList(): void {
      discard();
      if (!onList) box.replaceChildren(...kept);
      else if (searching) box.replaceChildren();
      [onList, searching, kept] = [true, false, []];
    },
  };
}
