/** 검색 워커가 한 일 하나. 시각은 `Date.now()`로, 메인 스레드와 같은 시계다 (Spec "검색 기록") */
export interface Job {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
}

export const JOB_LIMIT = 64;

/** 끝난 일을 장부에 더한다. 장부는 최근 `JOB_LIMIT`개만 든다 */
export function noteJob(jobs: Job[], kind: string, start: number): void {
  jobs.push({ kind, start, end: Date.now() });
  if (jobs.length > JOB_LIMIT) jobs.shift();
}

/**
 * 보낸 시각부터 처리를 시작한 시각까지 워커가 하던 일의 종류별 ms. 기다리지 않았으면 빈 객체,
 * 보낸 시각이 수가 아니면 undefined다. 장부가 보낸 시각까지 닿지 못하면 닿은 데까지만 센다
 */
export function queuedBehind(
  jobs: readonly Job[],
  sentAt: unknown,
  startedAt: number,
): Record<string, number> | undefined {
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return undefined;
  const out: Record<string, number> = {};
  for (const job of jobs) {
    const ms = Math.min(job.end, startedAt) - Math.max(job.start, sentAt);
    if (ms > 0) out[job.kind] = (out[job.kind] ?? 0) + ms;
  }
  return out;
}
