/**
 * 검색 색인 워커. DB 연결을 단독 소유하고 동기화와 질의를 직렬로 처리한다
 * (docs/design/20261015-1821-search-index.tdd.md "워커 하나가 DB를 소유한다").
 */
import { statSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

import type {
  IndexProgress,
  SearchReply,
  SearchRequest,
  SearchResult,
  WorkerInit,
} from "./protocol.js";
import { type Job, noteJob, queuedBehind } from "./queued-behind.js";
import { SearchStore } from "./store.js";

const init = workerData as WorkerInit;
const port = parentPort!;

/** 이번 기동에서 동기화를 마친 경로와, 그때의 지문 */
const synced = new Map<string, { ino: number; size: number } | null>();

/** 이 워커가 최근에 한 일. 검색이 무엇 뒤에 줄 섰는지 가리는 데만 쓴다 (Spec "검색 기록") */
const jobs: Job[] = [];

let store: SearchStore | null = null;
let unavailable: string | null = null;
try {
  store = SearchStore.open(init.cacheDir);
} catch (err) {
  unavailable = (err as Error).message;
}

function fingerprint(p: string): { ino: number; size: number } | null {
  try {
    const s = statSync(p);
    return { ino: s.ino, size: s.size };
  } catch {
    return null;
  }
}

function syncPath(s: SearchStore, p: string): void {
  const before = fingerprint(p);
  s.sync(p);
  synced.set(p, before);
}

/** 지문이 바뀐 경로만 다시 동기화한다. 첫 동기화 전인 경로는 백그라운드에 맡긴다. */
function refresh(s: SearchStore, paths: readonly string[]): number {
  let count = 0;
  for (const p of paths) {
    if (!synced.has(p)) continue;
    const prev = synced.get(p);
    const now = fingerprint(p);
    if (
      prev === null ||
      now === null ||
      prev === undefined ||
      prev.ino !== now.ino ||
      prev.size !== now.size
    ) {
      syncPath(s, p);
      count++;
    }
  }
  return count;
}

function progress(s: SearchStore): {
  readonly index: IndexProgress;
  readonly eligible: Set<string>;
} {
  const failed: { path: string; reason: string }[] = [];
  const suspect: string[] = [];
  const eligible = new Set<string>();
  for (const state of s.states(init.paths)) {
    if (state.failure === null) eligible.add(state.path);
    if (!synced.has(state.path)) continue;
    if (state.failure !== null) {
      failed.push({ path: state.path, reason: state.failure });
    }
    if (state.suspect) suspect.push(state.path);
  }
  return {
    index: {
      ready: synced.size === init.paths.length,
      indexedSessions: synced.size,
      totalSessions: init.paths.length,
      failed,
      suspect,
    },
    eligible,
  };
}

function handle(req: SearchRequest, startedAt: number): SearchReply {
  if (store === null) {
    return {
      id: req.id,
      error: { code: "unavailable", message: unavailable ?? "알 수 없음" },
    };
  }
  let waited: Record<string, number> | undefined;
  try {
    waited = queuedBehind(jobs, req.sentAt, startedAt);
  } catch {
    // 장부가 실패해도 검색에는 답한다. 기다린 시간만 빠진다
  }
  const start = performance.now();
  try {
    if (req.kind === "relaxed") {
      // 직전 전 세션 검색이 이미 색인을 맞췄으므로 다시 맞추지 않는다
      const { eligible } = progress(store);
      return {
        id: req.id,
        result: {
          kind: "relaxed",
          relaxed: store.relaxedAll(req.query, eligible, req.filters),
          durationMs: performance.now() - start,
        },
      };
    }
    if (req.kind === "excluded") {
      // 직전 전 세션 검색이 이미 색인을 맞췄으므로 다시 맞추지 않는다
      const { eligible } = progress(store);
      return {
        id: req.id,
        result: {
          kind: "excluded",
          excludedMatchCount: store.excludedAll(
            req.query,
            eligible,
            req.filters,
          ),
          durationMs: performance.now() - start,
        },
      };
    }
    const syncStart = performance.now();
    const syncedFiles = refresh(
      store,
      req.kind === "all" ? init.paths : [req.path],
    );
    const syncMs = performance.now() - syncStart;
    const { index, eligible } = progress(store);
    let result: SearchResult;
    if (req.kind === "all") {
      const r = store.searchAll(req.query, eligible, req.filters);
      result = {
        kind: "all",
        index,
        sessions: r.sessions,
        truncatedSessions: r.truncatedSessions,
        durationMs: performance.now() - start,
        syncMs,
        syncedFiles,
        queuedBehind: waited,
      };
    } else {
      const r = eligible.has(req.path)
        ? store.searchOne(req.query, req.path, req.filters)
        : { matchCount: 0, matches: [], excludedMatchCount: 0 };
      result = {
        kind: "one",
        index,
        matchCount: r.matchCount,
        matches: r.matches,
        excludedMatchCount: r.excludedMatchCount,
        durationMs: performance.now() - start,
        syncMs,
        syncedFiles,
        queuedBehind: waited,
      };
    }
    return { id: req.id, result };
  } catch (err) {
    return {
      id: req.id,
      error: { code: "failed", message: (err as Error).message },
    };
  }
}

port.on("message", (req: SearchRequest) => {
  const startedAt = Date.now();
  port.postMessage(handle(req, startedAt));
  noteJob(jobs, req.kind, startedAt);
});

/**
 * 최근에 바뀐 세션부터 한 파일씩 동기화한다. 파일 사이마다 이벤트 루프에
 * 양보해 그 사이에 들어온 검색 요청을 먼저 처리한다 (Spec "기동과 첫 생성").
 */
function background(): void {
  if (store === null) return;
  const s = store;
  const queue = [...init.paths]
    .map((p) => {
      try {
        return { p, mtime: statSync(p).mtimeMs };
      } catch {
        return { p, mtime: -Infinity };
      }
    })
    .sort((a, b) => b.mtime - a.mtime)
    .map(({ p }) => p);
  const step = () => {
    const startedAt = Date.now();
    const next = queue.shift();
    if (next === undefined) {
      building = false;
      return;
    }
    if (!synced.has(next)) syncPath(s, next);
    noteJob(jobs, "background", startedAt);
    setImmediate(step);
  };
  setImmediate(step);
}

/** 기동 때의 첫 동기화(`background`)가 아직 도는 중인가 */
let building = true;

/** 쉬는 동안 색인을 맞추는 주기의 기본값 (Spec "쉬는 동안 갱신") */
const IDLE_REFRESH_MS = 60_000;

/**
 * 주기마다 지문이 바뀐 경로를 한 파일씩 동기화해, 다음 검색이 기다릴 동기화를
 * 줄인다. 동기화한 파일 사이마다 이벤트 루프에 양보해 그 사이에 들어온 검색
 * 요청을 먼저 처리한다. 한 바퀴가 끝난 뒤에야 다음 바퀴를 예약하므로 두 바퀴가
 * 겹치지 않고, 첫 동기화가 끝나기 전에는 돌지 않는다 (Spec "쉬는 동안 갱신").
 */
function idle(): void {
  const every = init.idleRefreshMs ?? IDLE_REFRESH_MS;
  if (store === null || every <= 0) return;
  const s = store;
  const round = () => {
    const queue = building ? [] : [...synced.keys()];
    const step = () => {
      const startedAt = Date.now();
      for (;;) {
        const next = queue.shift();
        if (next === undefined) {
          noteJob(jobs, "idle", startedAt);
          setTimeout(round, every);
          return;
        }
        let count = 0;
        try {
          count = refresh(s, [next]);
        } catch (err) {
          // 여기서 던지면 워커가 죽어 모든 검색이 막힌다. 이 바퀴를 접고 다음
          // 주기에 다시 본다. 그 사이의 검색은 요청 때의 갱신이 맡는다. 바퀴를
          // 접으므로 실패 한 줄은 바퀴당 한 번 이하다
          process.stderr.write(
            `[sessgraph] 쉬는 동안 색인 갱신이 실패해 이 바퀴를 접습니다: ${(err as Error).message}\n`,
          );
          queue.length = 0;
        }
        if (count > 0) {
          noteJob(jobs, "idle", startedAt);
          setImmediate(step);
          return;
        }
      }
    };
    step();
  };
  setTimeout(round, every);
}

background();
idle();
