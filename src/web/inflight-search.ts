/**
 * 도는 중인 검색과 같은 제출을 삼킨다. 새로 보내면 화면이 앞 응답을 버리고 뒤 응답을
 * 처음부터 기다린다(Spec "화면").
 */

/** 이보다 오래 걸린 요청은 응답이 오지 않을 수 있어 다시 보낸다 */
export const INFLIGHT_REUSE_MS = 60_000;

export function createInflightSearch(now: () => number) {
  let pending: {
    key: string;
    startedAt: number;
    current: () => boolean;
  } | null = null;
  return {
    /** 같은 검색의 응답을 화면이 아직 기다리는가 */
    has(key: string): boolean {
      return (
        pending !== null &&
        pending.key === key &&
        pending.current() &&
        now() - pending.startedAt < INFLIGHT_REUSE_MS
      );
    },
    /** 요청을 보낼 때 부른다. 돌려주는 함수는 응답이나 오류를 받은 뒤 부른다 */
    start(key: string, current: () => boolean): () => void {
      const mine = { key, startedAt: now(), current };
      pending = mine;
      return () => {
        if (pending === mine) pending = null;
      };
    },
    /** 창이 가려지면 요청이 끊길 수 있어, 다음 제출은 새로 보낸다 */
    forget(): void {
      pending = null;
    },
  };
}
