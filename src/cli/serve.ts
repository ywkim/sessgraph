import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { readSessionMeta } from "../core/session-meta.js";
import type { SessionMeta } from "../core/session-meta.js";
import {
  buildIndexResumable,
  type IndexCheckpoint,
} from "../core/build-index.js";
import { isNotfoundReason } from "../core/notfound-reasons.js";
import { parseUiEvent } from "../core/ui-events.js";
import { attributeOne } from "../core/search.js";
import { parseSearchFilters } from "../core/search-filters.js";
import { buildSegmentDetail, isCollapsedByDefault } from "../core/serve.js";
import type {
  IndexResult,
  IndexStatus,
  NodeIndex,
  NodeBody,
  SearchFilters,
  SearchMatch,
  ExcludedResponse,
  RelaxedResponse,
  SearchResponse,
  SessionSearchResponse,
  SessionSummary,
} from "../core/types.js";
import { SearchIndexClient, SearchIndexError } from "./search-index/client.js";
import { decisionViews, recordDecision } from "./decisions.js";
import { FileSearchLog, isSearchSource } from "./search-log.js";
import type { SearchLog, SearchSource } from "./search-log.js";
import type { IndexProgress, WorkerMatch } from "./search-index/protocol.js";

/** Spec "Interface" — 지정 포트가 사용 중이어도 다른 포트를 고르지 않는다. */
export const DEFAULT_PORT = 7377;

/** 정적 자산은 `dist/web/`에 놓인다 (`npm run build`가 `src/web/`에서 복사). */
const WEB_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "web",
);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

/** 기동 시점 파일 상태 지문. 상주 인덱스가 그 지문 기준으로 여전히 유효한지 판단하는 데 쓴다. */
export type FileSnapshot = {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
};

/** 파일을 stat해 지문을 뜬다. */
export function snapshotOf(filePath: string): FileSnapshot {
  const stat = statSync(filePath);
  return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

/**
 * 두 지문을 비교해 baseline이 낡았는지 판정하는 순수 함수.
 *
 * `size`나 `mtime`(초 단위) 단독으로는 놓치는 변경이 실측으로 확인됐다 —
 * 같은 길이 문자열로 치환하는 `reattach`(uuid→uuid)는 size가 그대로고,
 * `reattach`/`revert`는 temp+rename이라 매번 새 inode를 받지만 제3의
 * 도구가 in-place로 고치면 ino는 유지된 채 mtime만 바뀔 수 있다.
 * `{ino, size, mtimeMs}` 세 값을 모두 비교해야 두 경로 다 잡힌다. 값
 * 비교만 하는 순수 함수로 둔 이유는, 실제 파일에서 이 세 축을 독립적으로
 * 재현하려 하면 파일시스템의 타임스탬프 정밀도 한계(예: `utimesSync`가
 * 밀리초 미만을 못 담는 것)에 부딪히기 때문이다 — 축별 회귀 테스트는
 * 이 함수를 직접 호출해 검증한다.
 */
export function isStale(
  current: FileSnapshot,
  baseline: FileSnapshot,
): boolean {
  return (
    current.ino !== baseline.ino ||
    current.size !== baseline.size ||
    current.mtimeMs !== baseline.mtimeMs
  );
}

/** Spec "HTTP 엔드포인트" — 검색어 상한(코드 포인트). */
const MAX_QUERY_CODE_POINTS = 1000;

/** Spec "`serve` 옵션" — `$XDG_CACHE_HOME/sessgraph`, 없으면 `~/.cache/sessgraph`. */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(base, "sessgraph");
}

function currentlyStale(filePath: string, baseline: FileSnapshot): boolean {
  let current: FileSnapshot;
  try {
    current = snapshotOf(filePath);
  } catch {
    return true; // 파일이 사라졌다면 당연히 stale이다
  }
  return isStale(current, baseline);
}

/** 한 시점의 파일에서 뽑아낸 인덱스와, 그 시점의 파일 지문. */
export type IndexState = {
  readonly snapshot: FileSnapshot;
  readonly index: IndexResult;
  readonly nodes: ReadonlyMap<string, NodeIndex>;
  /** 다음 갱신이 덧붙은 줄만 읽게 하는 지점. 없으면 전체를 읽는다 */
  readonly checkpoint: IndexCheckpoint | null;
  /** 덧붙은 줄만 읽어 만든 상태인가 */
  readonly resumed: boolean;
};

/**
 * 파일을 인덱싱해 상태 한 벌을 만든다.
 *
 * 스냅샷은 반드시 인덱싱 **전에** 찍는다. 인덱싱은 파일을 순차로 읽으므로
 * 즉시 끝나지 않고(실측 823MB 파일 기준 약 1초), 그 사이에 파일이 바뀌면
 * 인덱싱 결과는 이미 그 변경을 일부만 반영한 상태다. 스냅샷을 나중에 찍으면
 * 변경 이후 지문을 baseline으로 삼아 "최신"이라고 오판하고 그 어긋남을
 * 영구히 놓친다. 먼저 찍으면 다음 요청에서 불일치로 잡혀 다시 인덱싱된다.
 */
export function loadIndexState(
  filePath: string,
  previous: IndexState | null = null,
): IndexState {
  const snapshot = snapshotOf(filePath);
  const { index, nodes, checkpoint, resumed } = buildIndexResumable(
    filePath,
    previous?.checkpoint,
  );
  return { snapshot, index, nodes, checkpoint, resumed };
}

/**
 * 세션 id를 절대경로에서 파생한다 — 파일명(basename)이 아니라 경로
 * 전체를 해시한다. Claude Code 세션 저장 구조상 basename이 uuid처럼
 * 보이지만, 이 도구가 받는 파일은 그 구조에 한정되지 않는다 —
 * `reattach`가 만드는 `{file}.bak.{시각}` 백업이나 사용자가 복사해 둔
 * 사본은 서로 다른 디렉터리에서 같은 파일명을 가질 수 있다. id가
 * 충돌하면 서로 다른 세션이 조용히 섞인다
 * (docs/design/20260905-0641-multi-session-serve.tdd.md).
 */
export function sessionIdOf(filePath: string): string {
  return createHash("sha256")
    .update(path.resolve(filePath))
    .digest("hex")
    .slice(0, 12);
}

/** 화면에 보여줄 이름. 조회에는 쓰지 않으므로 중복되어도 안전하다. */
function labelOf(filePath: string): string {
  const resolved = path.resolve(filePath);
  const parent = path.basename(path.dirname(resolved));
  return path.join(parent, path.basename(resolved));
}

/** 세션 하나의 상태 — 등록되었지만 아직 안 읽었거나, 읽었거나, 실패했다. */
type SessionEntry = {
  readonly id: string;
  readonly label: string;
  readonly filePath: string;
  state: IndexState | null;
  failure: string | null;
  /** 목록용 메타 캐시. 파일 지문이 바뀌면 다시 읽는다 */
  meta?: { readonly snapshot: FileSnapshot; readonly value: SessionMeta };
};

const NOT_FOUND = "파일을 찾을 수 없습니다";

/** 존재하는 경로만 등록한다. 등록 시점에 존재 여부를 확정하고, 내용은 읽지 않는다. */
export function registerSessions(
  filePaths: readonly string[],
): Map<string, SessionEntry> {
  const registry = new Map<string, SessionEntry>();
  for (const filePath of filePaths) {
    const id = sessionIdOf(filePath);
    const label = labelOf(filePath);
    const exists = existsSync(filePath);
    registry.set(id, {
      id,
      label,
      filePath,
      state: null,
      failure: exists ? null : `${NOT_FOUND}: ${filePath}`,
    });
  }
  return registry;
}

/**
 * 목록 항목 하나를 만든다. 요청마다 파일을 stat해 존재를 확인하고(기동 뒤 삭제·
 * 복구를 반영), 지문이 바뀐 경우에만 메타를 다시 읽는다. 읽기 오류는 이 세션을
 * 실패로 승격한다 — 빈 값으로 채우지 않는다.
 */
function summaryOf(entry: SessionEntry): SessionSummary {
  let snapshot: FileSnapshot | null = null;
  let failure = entry.failure;
  try {
    snapshot = snapshotOf(entry.filePath);
    if (failure?.startsWith(NOT_FOUND)) failure = entry.failure = null;
  } catch (err) {
    failure =
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? `${NOT_FOUND}: ${entry.filePath}`
        : (err as Error).message;
  }

  let meta: SessionMeta | null = null;
  if (failure === null && snapshot) {
    if (!entry.meta || isStale(snapshot, entry.meta.snapshot)) {
      try {
        entry.meta = { snapshot, value: readSessionMeta(entry.filePath) };
      } catch (err) {
        delete entry.meta;
        failure = (err as Error).message;
      }
    }
    meta = entry.meta?.value ?? null;
  }

  const failed = failure !== null;
  let filteredNodeCount: number | null = null;
  if (!failed && entry.state) {
    filteredNodeCount = 0;
    for (const node of entry.state.nodes.values()) {
      if (!isCollapsedByDefault(node)) filteredNodeCount++;
    }
  }
  return {
    id: entry.id,
    label: entry.label,
    status: failed ? "failed" : entry.state ? "ready" : "unread",
    failure,
    firstTimestamp: meta?.firstTimestamp ?? null,
    filteredNodeCount,
    title: meta?.title ?? null,
    titleSource: meta?.titleSource ?? null,
    lastModifiedAt:
      snapshot && !failed ? new Date(snapshot.mtimeMs).toISOString() : null,
  };
}

/**
 * 요청 시점 세션 상태가 없거나 낡았으면 (다시) 인덱싱해 교체한다.
 *
 * `buildIndexResumable`은 동기 함수라 Node의 단일 스레드 이벤트 루프 안에서
 * 한 요청의 (재)인덱싱이 끝나기 전까지 다른 요청이 끼어들 수 없다 — 별도의
 * in-flight 잠금 없이도 중복 인덱싱이 생기지 않는다. 세션이 여럿이면 이
 * 성질은 동시에 "한 세션의 인덱싱이 다른 세션 요청을 그 시간만큼 막는다"는
 * 결과로도 나타난다 — 혼자 쓰는 도구이고 실측 1초대~2.14초라 지금은
 * 감수한다 (docs/design/20260905-0641-multi-session-serve.tdd.md).
 *
 * 실패하면 `entry.failure`에 사유를 남기고 `state`는 갱신하지 않는다 —
 * 낡은 인덱스로 조용히 폴백하지 않는다는 원칙은 세션이 여럿이어도 그대로
 * 유지하되, 그 실패의 범위는 이 세션 하나로 국한한다.
 */
function ensureFresh(
  entry: SessionEntry,
): { readonly state: IndexState } | { readonly error: string } {
  if (entry.state && !currentlyStale(entry.filePath, entry.state.snapshot)) {
    return { state: entry.state };
  }
  try {
    const stale = entry.state;
    entry.state = loadIndexState(entry.filePath, stale);
    // 다시 읽은 것만 남긴다 — 이어 읽기가 실제로 걸리는지 서버 로그로 센다
    if (stale) {
      console.log(
        `색인 갱신 ${entry.id} ${entry.state.resumed ? "이어" : "전체"} ${Math.round(entry.state.index.durationMs)}ms`,
      );
    }
    entry.failure = null;
    return { state: entry.state };
  } catch (err) {
    const message = (err as Error).message;
    entry.failure = message;
    return { error: message };
  }
}

/** 서버가 발급하는 검색 id. 16자리 16진수다 */
const SEARCH_ID_PATTERN = /^[0-9a-f]{16}$/;

/** 서버가 기억하는 최근 전 세션 검색의 수. "이게 답" 기록을 채우는 데만 쓴다 */
export const ISSUED_SEARCH_LIMIT = 100;

/** 화면에 내보낸 전 세션 검색 하나. 기록이 화면과 같은 목록을 가리키게 한다 */
interface IssuedSearch {
  readonly source?: SearchSource;
  readonly query: string;
  readonly filters: SearchFilters;
  readonly matchCount: number;
  /** 순위 순. `uuids`는 그 세션이 보여 준 매치의 uuid이고 uuid가 없는 매치는 null */
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly uuids: readonly (string | null)[];
  }[];
}

/**
 * 여러 세션 위에서 동작하는 읽기 전용 요청 핸들러를 만든다.
 *
 * 세션 축은 경로 세그먼트(`/api/session/:id/...`)로 표현한다 — 조회
 * 문자열에 기본값을 두면 축을 빠뜨린 요청이 임의의 세션으로 조용히
 * 넘어갈 수 있다. 경로에 넣으면 누락은 문법적으로 무효(404)가 된다
 * (docs/design/20260905-0641-multi-session-serve.tdd.md 대안5).
 */
export function createRequestHandler(
  registry: Map<string, SessionEntry>,
  search: SearchIndexClient | null = null,
  searchLog: SearchLog | null = null,
  decisionDir: string | null = null,
  allowedHosts: readonly string[] = [],
): (req: IncomingMessage, res: ServerResponse) => void {
  const byPath = new Map<string, SessionEntry>();
  for (const entry of registry.values()) byPath.set(entry.filePath, entry);
  const issued = new Map<string, IssuedSearch>();

  return (req, res) => {
    // ADR-0003: 쓰기 API를 갖지 않는다. 경로 존재 여부와 무관하게 405다 —
    // 어떤 경로가 쓰기를 받는지 탐색당하지 않기 위해서다.
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, {
        error: "이 서버는 읽기 전용입니다. 파일 수정은 sessgraph CLI가 합니다",
      });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/api/sessions") {
      const source = validSource(url, res);
      if (source === null) return;
      sendJson(res, 200, [...registry.values()].map(summaryOf));
      searchLog?.record({
        ...source,
        kind: "list",
        sessionCount: registry.size,
      });
      return;
    }

    if (url.pathname === "/api/search") {
      const q = validQuery(url, res);
      if (q === null) return;
      const filters = validFilters(url, res);
      if (filters === null) return;
      const source = validSource(url, res);
      if (source === null) return;
      // 귀속하지 않는다 — 세션 인덱스를 만들면 메인 스레드가 멈춘다 (Spec "귀속")
      void respondSearch(res, search, async (client) => {
        const start = performance.now();
        const r = await client.searchAll(q, filters);
        const sessions = r.sessions.map((hits) => ({
          sessionId: byPath.get(hits.path)!.id,
          bestTier: hits.bestTier,
          latestAt: hits.latestAt,
          matchCount: hits.matchCount,
          matches: hits.matches,
        }));
        const searchId = randomBytes(8).toString("hex");
        const body: SearchResponse = {
          query: q,
          searchId,
          index: indexStatus(r.index, byPath, []),
          sessions,
          truncatedSessions: r.truncatedSessions,
          durationMs: performance.now() - start,
        };
        const matchCount = sessions.reduce((n, s) => n + s.matchCount, 0);
        if (searchLog !== null) {
          issued.set(searchId, {
            ...source,
            query: q,
            filters,
            matchCount,
            sessions: sessions.map((s) => ({
              sessionId: s.sessionId,
              uuids: s.matches.map((m) => m.uuid),
            })),
          });
          if (issued.size > ISSUED_SEARCH_LIMIT) {
            issued.delete(issued.keys().next().value!);
          }
        }
        searchLog?.record({
          ...source,
          kind: "search",
          query: q,
          filters,
          sessionId: null,
          results: sessions.map((s) => s.sessionId),
          matchCount,
          indexReady: body.index.ready,
          durationMs: body.durationMs,
          workerMs: r.durationMs,
          syncMs: r.syncMs,
          syncedFiles: r.syncedFiles,
          queuedBehind: r.queuedBehind,
          searchId,
        });
        return body;
      });
      return;
    }

    // 종류를 일부만 골랐을 때 화면이 결과를 그린 뒤 부른다. 흔한 낱말이면 본
    // 검색보다 오래 걸려 검색 응답과 나눈다
    if (url.pathname === "/api/search/excluded") {
      const q = validQuery(url, res);
      if (q === null) return;
      const filters = validFilters(url, res);
      if (filters === null) return;
      void respondSearch(res, search, async (client) => {
        const r = await client.excludedAll(q, filters);
        const body: ExcludedResponse = {
          query: q,
          excludedMatchCount: r.excludedMatchCount,
          durationMs: r.durationMs,
        };
        return body;
      });
      return;
    }

    // 0건일 때만 부른다. 남은 낱말이 흔하면 수 초가 걸려 검색 응답과 나눈다
    if (url.pathname === "/api/search/relaxed") {
      const q = validQuery(url, res);
      if (q === null) return;
      const filters = validFilters(url, res);
      if (filters === null) return;
      void respondSearch(res, search, async (client) => {
        const r = await client.relaxedAll(q, filters);
        const body: RelaxedResponse = {
          query: q,
          relaxed: r.relaxed,
          durationMs: r.durationMs,
        };
        return body;
      });
      return;
    }

    // 화면의 "이게 답"·"못 찾았다". GET이 기록을 남기는 것은 `/attribution`의
    // open과 같다 (Spec "검색 기록"). HEAD는 기록하지 않는다
    if (url.pathname === "/api/search/feedback") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "기록은 GET으로만 남깁니다" });
        return;
      }
      recordFeedback(url, res, issued, searchLog);
      return;
    }

    // 화면 기록(클릭·목록 떠남). GET이 기록을 남기는 것은 `/api/search/feedback`과 같다
    // (Spec "검색 기록"). HEAD는 기록하지 않는다
    if (url.pathname === "/api/ui-event") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "기록은 GET으로만 남깁니다" });
        return;
      }
      const source = validSource(url, res);
      if (source === null) return;
      if (searchLog === null) {
        sendJson(res, 503, { error: "검색 기록이 꺼져 있습니다" });
        return;
      }
      const parsed = parseUiEvent((name) => url.searchParams.get(name));
      if (!parsed.ok) {
        sendJson(res, 400, { error: parsed.error });
        return;
      }
      searchLog.record({ ...source, kind: "ui", ...parsed.event });
      sendJson(res, 200, { recorded: true });
      return;
    }

    // 화면의 결정 버튼. 질문은 캐시 디렉터리의 파일이고 답은 따로 덧붙인다
    // (docs/spec/20261221-1200-decision-buttons.spec.md). 세션 파일은 건드리지 않는다
    if (url.pathname === "/api/decisions") {
      if (decisionDir === null) {
        sendJson(res, 200, { decisions: [] });
        return;
      }
      const r = decisionViews(decisionDir);
      if (!r.ok) {
        sendJson(res, 500, { error: r.error });
        return;
      }
      sendJson(res, 200, { decisions: r.decisions });
      return;
    }
    if (url.pathname === "/api/decision") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "기록은 GET으로만 남깁니다" });
        return;
      }
      if (decisionDir === null) {
        sendJson(res, 503, { error: "결정 기록이 꺼져 있습니다" });
        return;
      }
      // 사람이 이 화면에서 누른 요청만 받는다. 다른 사이트가 사람 대신 답을 남기거나
      // (교차 출처), 이름을 바꿔 들어오는 요청(DNS rebinding)은 막는다
      const refusal = sameOriginRefusal(req, allowedHosts);
      if (refusal !== null) {
        sendJson(res, 403, { error: refusal });
        return;
      }
      const r = recordDecision(
        decisionDir,
        url.searchParams.get("id") ?? "",
        url.searchParams.get("value") ?? "",
        url.searchParams.get("rev") ?? "",
      );
      if (!r.ok) {
        sendJson(res, r.status, { error: r.error });
        return;
      }
      sendJson(res, 200, { recorded: true, at: r.at });
      return;
    }

    const sessionMatch = /^\/api\/session\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!sessionMatch) {
      void serveStatic(url.pathname, res);
      return;
    }

    const [, id, rest] = sessionMatch;
    const entry = registry.get(id!);
    if (!entry) {
      sendJson(res, 404, { error: `세션을 찾을 수 없습니다: ${id}` });
      return;
    }

    // 세션 인덱스 구축이 실패해도 검색은 답한다 — 귀속만 none이 된다 (Spec "귀속")
    if (rest === "/search") {
      const q = validQuery(url, res);
      if (q === null) return;
      const filters = validFilters(url, res);
      if (filters === null) return;
      const source = validSource(url, res);
      if (source === null) return;
      void respondSearch(res, search, async (client) => {
        const start = performance.now();
        const pending = client.searchOne(q, entry.filePath, filters);
        // 귀속용 인덱스를 워커 질의와 겹쳐 만든다. 질의 중에 덧붙은 레코드는
        // attribute의 ensureFresh가 다시 읽는다
        ensureFresh(entry);
        const r = await pending;
        const failed: IndexStatus["failed"][number][] = [];
        const matches = attribute(entry, r.matches, failed);
        const body: SessionSearchResponse = {
          query: q,
          index: indexStatus(r.index, byPath, failed),
          matchCount: r.matchCount,
          matches,
          truncated: r.matchCount > matches.length,
          excludedMatchCount: r.excludedMatchCount,
          durationMs: performance.now() - start,
        };
        searchLog?.record({
          ...source,
          kind: "search",
          query: q,
          filters,
          sessionId: entry.id,
          results: [],
          matchCount: r.matchCount,
          indexReady: body.index.ready,
          durationMs: body.durationMs,
          workerMs: r.durationMs,
          syncMs: r.syncMs,
          syncedFiles: r.syncedFiles,
          queuedBehind: r.queuedBehind,
        });
        return body;
      });
      return;
    }

    const attributionUuid = url.searchParams.get("uuid");
    if (rest === "/attribution" && !attributionUuid) {
      sendJson(res, 400, { error: "uuid가 필요합니다" });
      return;
    }

    const fresh = ensureFresh(entry);
    if ("error" in fresh) {
      sendJson(res, 500, {
        error: `파일이 바뀌어 다시 인덱싱했지만 실패했습니다: ${fresh.error}`,
      });
      return;
    }
    const { index, nodes } = fresh.state;

    if (rest === "/index") {
      const source = validSource(url, res);
      if (source === null) return;
      sendJson(res, 200, index);
      searchLog?.record({ ...source, kind: "view", sessionId: entry.id });
      return;
    }

    // 전 세션 검색 결과에서 매치를 눌렀을 때 그 레코드의 조각을 찾는다 (Spec "귀속")
    if (rest === "/attribution") {
      // 결과에서 눌러 온 요청만 q·rank를 싣는다 — 새로 고침은 기록하지 않는다
      const fromQuery = url.searchParams.get("q");
      const rank = Number(url.searchParams.get("rank"));
      // 조건이 올바르지 않으면 응답은 그대로 하고 open만 남기지 않는다
      const parsed = parseSearchFilters(filterParams(url));
      if (fromQuery && Number.isInteger(rank) && rank > 0 && parsed.ok) {
        // 서버가 발급한 형식이 아닌 값은 버린다. 로그에 임의의 문자열을 남기지 않는다
        const searchId = url.searchParams.get("searchId") ?? "";
        const source = validSource(url, res);
        if (source === null) return;
        searchLog?.record({
          ...source,
          kind: "open",
          query: fromQuery,
          filters: parsed.filters,
          sessionId: entry.id,
          rank,
          uuid: attributionUuid!,
          ...(SEARCH_ID_PATTERN.test(searchId) ? { searchId } : {}),
        });
      }
      sendJson(res, 200, attributeOne(index, nodes, attributionUuid));
      return;
    }

    if (rest!.startsWith("/segment/")) {
      const rootUuid = decodeURIComponent(rest!.slice("/segment/".length));
      const detail = buildSegmentDetail(index, nodes, entry.filePath, rootUuid);
      if (!detail) {
        sendJson(res, 404, {
          error: `세그먼트를 찾을 수 없습니다: ${rootUuid}`,
        });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    if (rest === "/body") {
      const uuid = url.searchParams.get("uuid");
      const node = uuid ? nodes.get(uuid) : undefined;
      if (!uuid || !node) {
        sendJson(res, 404, { error: `노드를 찾을 수 없습니다: ${uuid ?? ""}` });
        return;
      }
      let raw: string;
      try {
        raw = readLineAt(entry.filePath, node.byteOffset, node.byteLength);
      } catch (err) {
        sendJson(res, 409, {
          error: `본문을 읽지 못했습니다: ${(err as Error).message}`,
        });
        return;
      }
      // 위 ensureFresh가 대부분의 어긋남을 이미 재인덱싱으로 해소하지만,
      // 요청 처리 도중(재인덱싱 이후 seek 이전) 파일이 또 바뀌는 좁은 창은
      // 여전히 남는다. uuid 불일치는 그 마지막 방어선이다 (Spec "엣지 케이스").
      if (!rawMatchesUuid(raw, uuid)) {
        sendJson(res, 409, {
          error: "파일이 변경되었습니다. 잠시 후 다시 시도하세요",
        });
        return;
      }
      const body: NodeBody = { uuid, raw };
      sendJson(res, 200, body);
      return;
    }

    sendJson(res, 404, { error: "찾을 수 없습니다" });
  };
}

/** Spec "HTTP 엔드포인트" — 앞뒤 공백을 자르지 않는다. 무효면 400을 보내고 null. */
function validQuery(url: URL, res: ServerResponse): string | null {
  const q = url.searchParams.get("q");
  if (!q) {
    sendJson(res, 400, { error: "검색어가 필요합니다" });
    return null;
  }
  let codePoints = 0;
  for (const _ of q) codePoints++;
  if (codePoints > MAX_QUERY_CODE_POINTS) {
    sendJson(res, 400, { error: "검색어가 너무 깁니다" });
    return null;
  }
  return q;
}

function filterParams(url: URL): {
  since: string | null;
  until: string | null;
  tiers: string | null;
} {
  return {
    since: url.searchParams.get("since"),
    until: url.searchParams.get("until"),
    tiers: url.searchParams.get("tiers"),
  };
}

/** Spec "검색 조건" — 무효면 400을 보내고 null. */
/**
 * `source`는 LLM이 API로 부를 때만 싣는다. 값이 없으면 `{}`(사람), `llm`이면
 * `{source: "llm"}`, 그 밖의 값이면 400을 답하고 null이다.
 */
function validSource(
  url: URL,
  res: ServerResponse,
): { source?: SearchSource } | null {
  const raw = url.searchParams.get("source");
  if (raw === null) return {};
  if (!isSearchSource(raw)) {
    sendJson(res, 400, { error: "source는 llm만 받습니다" });
    return null;
  }
  return { source: raw };
}

function sourceOf(found: IssuedSearch): { source?: SearchSource } {
  return found.source === undefined ? {} : { source: found.source };
}

function validFilters(url: URL, res: ServerResponse): SearchFilters | null {
  const parsed = parseSearchFilters(filterParams(url));
  if (!parsed.ok) {
    sendJson(res, 400, { error: parsed.error });
    return null;
  }
  return parsed.filters;
}

/**
 * `answer`·`notfound`·`reason` 기록 (Spec "검색 기록"). 화면은 `searchId`와 `uuid`만
 * 보낸다. 순위·위치·표시 목록은 서버가 그 검색에 내보낸 목록에서 채우므로
 * 화면이 보낸 값을 믿지 않고, 발급하지 않은 id나 그 결과에 없는 매치는 남기지 않는다.
 */
function recordFeedback(
  url: URL,
  res: ServerResponse,
  issued: ReadonlyMap<string, IssuedSearch>,
  searchLog: SearchLog | null,
): void {
  if (searchLog === null) {
    sendJson(res, 503, { error: "검색 기록이 꺼져 있습니다" });
    return;
  }
  const kind = url.searchParams.get("kind");
  if (kind !== "answer" && kind !== "notfound" && kind !== "reason") {
    sendJson(res, 400, {
      error: "kind는 answer, notfound, reason 중 하나여야 합니다",
    });
    return;
  }
  const searchId = url.searchParams.get("searchId") ?? "";
  const found = SEARCH_ID_PATTERN.test(searchId)
    ? issued.get(searchId)
    : undefined;
  if (!found) {
    sendJson(res, 404, {
      error:
        "찾을 수 없는 검색입니다 (서버가 다시 시작했거나 오래된 검색입니다)",
    });
    return;
  }
  if (kind === "reason") {
    const reason = url.searchParams.get("reason") ?? "";
    if (!isNotfoundReason(reason)) {
      sendJson(res, 400, { error: "알 수 없는 reason입니다" });
      return;
    }
    searchLog.record({
      ...sourceOf(found),
      kind: "notfound-reason",
      searchId,
      query: found.query,
      filters: found.filters,
      reason,
    });
    sendJson(res, 200, { recorded: true });
    return;
  }
  if (kind === "notfound") {
    searchLog.record({
      ...sourceOf(found),
      kind,
      searchId,
      query: found.query,
      filters: found.filters,
      matchCount: found.matchCount,
    });
    sendJson(res, 200, { recorded: true });
    return;
  }
  const sessionId = url.searchParams.get("sessionId") ?? "";
  const uuid = url.searchParams.get("uuid") ?? "";
  const at = found.sessions.findIndex((s) => s.sessionId === sessionId);
  const shown = at < 0 ? undefined : found.sessions[at]!.uuids;
  const index = shown === undefined || uuid === "" ? -1 : shown.indexOf(uuid);
  if (shown === undefined || index < 0) {
    sendJson(res, 404, { error: "그 검색 결과에 없는 매치입니다" });
    return;
  }
  searchLog.record({
    ...sourceOf(found),
    kind,
    searchId,
    query: found.query,
    filters: found.filters,
    sessionId,
    rank: at + 1,
    snippetIndex: index + 1,
    uuid,
    shown,
  });
  sendJson(res, 200, { recorded: true });
}

/** 색인을 열 수 없으면 503, 그 밖의 실패는 500. 다른 기능에는 영향이 없다 (Spec "기동과 첫 생성"). */
async function respondSearch(
  res: ServerResponse,
  search: SearchIndexClient | null,
  run: (client: SearchIndexClient) => Promise<unknown>,
): Promise<void> {
  if (search === null) {
    sendJson(res, 503, {
      error: "검색 색인을 만들 수 없습니다: 검색 색인이 연결되지 않았습니다",
    });
    return;
  }
  try {
    sendJson(res, 200, await run(search));
  } catch (err) {
    if (err instanceof SearchIndexError && err.code === "unavailable") {
      sendJson(res, 503, {
        error: `검색 색인을 만들 수 없습니다: ${err.message}`,
      });
    } else {
      sendJson(res, 500, {
        error: `검색하지 못했습니다: ${(err as Error).message}`,
      });
    }
  }
}

/**
 * 세션 하나 검색의 매치를 조각에 귀속시킨다. 인덱스 구축이 실패하면 매치는
 * 모두 none이고 사유를 `failed`에 더한다 (Spec "귀속").
 */
function attribute(
  entry: SessionEntry,
  matches: readonly WorkerMatch[],
  failed: IndexStatus["failed"][number][],
): SearchMatch[] {
  if (matches.length === 0) return [];
  const fresh = ensureFresh(entry);
  if ("error" in fresh) {
    failed.push({ sessionId: entry.id, reason: fresh.error });
  }
  return matches.map((m) => ({
    tier: m.tier,
    timestamp: m.timestamp,
    excerpt: m.excerpt,
    uuid: m.uuid,
    attribution:
      "error" in fresh
        ? { kind: "none" }
        : attributeOne(fresh.state.index, fresh.state.nodes, m.uuid),
  }));
}

function indexStatus(
  progress: IndexProgress,
  byPath: ReadonlyMap<string, SessionEntry>,
  attributionFailures: readonly IndexStatus["failed"][number][],
): IndexStatus {
  return {
    ready: progress.ready,
    indexedSessions: progress.indexedSessions,
    totalSessions: progress.totalSessions,
    failed: [
      ...progress.failed.map((f) => ({
        sessionId: byPath.get(f.path)!.id,
        reason: f.reason,
      })),
      ...attributionFailures,
    ],
    suspect: progress.suspect.map((p) => byPath.get(p)!.id),
  };
}

async function serveStatic(pathname: string, res: ServerResponse) {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  // 경로 탈출 차단 — 정적 루트 밖의 파일을 읽지 않는다.
  const resolved = path.resolve(WEB_ROOT, relative);
  if (resolved !== WEB_ROOT && !resolved.startsWith(WEB_ROOT + path.sep)) {
    sendJson(res, 404, { error: "찾을 수 없습니다" });
    return;
  }
  try {
    const content = await readFile(resolved);
    res.writeHead(200, {
      "content-type":
        MIME[path.extname(resolved)] ?? "application/octet-stream",
    });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: "찾을 수 없습니다" });
  }
}

/**
 * 기록을 남기는 요청이 이 화면에서 온 것인지 본다. 거절 사유를 돌려주고 통과면 null이다.
 * 헤더가 없는 로컬 도구(curl)는 통과한다. 브라우저는 `Sec-Fetch-Site`·`Origin`을 늘 싣는다.
 */
export function sameOriginRefusal(
  req: IncomingMessage,
  allowedHosts: readonly string[] = [],
): string | null {
  const port = req.socket.localPort;
  const host = (req.headers.host ?? "").toLowerCase();
  const loopback = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  if (!loopback && !allowedHosts.includes(host)) {
    return "이 주소로는 기록할 수 없습니다";
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") {
    return "다른 출처의 요청은 기록할 수 없습니다";
  }
  const origin = req.headers.origin;
  // 프록시(tailscale serve 등)를 거친 허용 주소는 https로 들어온다
  const originOk =
    origin === undefined ||
    origin === `http://${host}` ||
    (!loopback && origin === `https://${host}`);
  if (!originOk) {
    return "다른 출처의 요청은 기록할 수 없습니다";
  }
  return null;
}

/** `--allowed-host` 값(쉼표로 구분한 Host 헤더 값)을 검사해 목록으로 만든다. 잘못된 값은 오류 문구를 낸다 */
export function parseAllowedHosts(
  raw: string | undefined,
): { ok: true; hosts: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, hosts: [] };
  const hosts: string[] = [];
  for (const part of raw.split(",")) {
    const h = part.trim().toLowerCase();
    if (h === "") continue;
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(h)) {
      return {
        ok: false,
        error: `--allowed-host 값이 올바르지 않습니다: ${part.trim()} (호스트 이름이나 호스트:포트만, 쉼표로 구분)`,
      };
    }
    const port = h.split(":")[1];
    if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
      return {
        ok: false,
        error: `--allowed-host의 포트가 범위(1~65535)를 벗어났습니다: ${part.trim()}`,
      };
    }
    hosts.push(h);
  }
  // 값을 줬는데 하나도 못 읽었으면 허용을 넣었다고 믿는 운영자에게 침묵하지 않는다
  if (hosts.length === 0) {
    return {
      ok: false,
      error: "--allowed-host 값이 비었습니다 (호스트 이름이나 호스트:포트)",
    };
  }
  return { ok: true, hosts };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** 인덱스가 기록한 바이트 범위만 읽는다 — 파일 전체를 올리지 않는다. */
function readLineAt(
  filePath: string,
  byteOffset: number,
  byteLength: number,
): string {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(byteLength);
    const read = readSync(fd, buf, 0, byteLength, byteOffset);
    return buf.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function rawMatchesUuid(raw: string, uuid: string): boolean {
  try {
    return (JSON.parse(raw) as { uuid?: unknown }).uuid === uuid;
  } catch {
    return false;
  }
}

/**
 * `sessgraph serve <file...> [--port n]` — 127.0.0.1에만 바인딩하는
 * 읽기 전용 뷰어 서버를 기동하고 포그라운드에 머무른다
 * (docs/spec/20260902-0420-serve-command.spec.md).
 *
 * 반환하는 Promise는 서버가 닫힐 때(SIGINT) 종료 코드로 resolve한다.
 */
export function runServe(
  argv: readonly string[],
  log: (line: string) => void = (line) => console.log(line),
  logError: (line: string) => void = (line) => console.error(line),
): Promise<number> {
  let values: {
    port?: string;
    "cache-dir"?: string;
    "allowed-host"?: string;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        port: { type: "string" },
        "cache-dir": { type: "string" },
        "allowed-host": { type: "string" },
      },
    }));
  } catch (err) {
    logError(`인자 파싱 실패: ${(err as Error).message}`);
    return Promise.resolve(2);
  }

  const files = positionals;
  if (files.length === 0) {
    logError("세션 파일 경로가 필요합니다");
    return Promise.resolve(2);
  }

  let port = DEFAULT_PORT;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      logError(`포트 값이 올바르지 않습니다: ${values.port}`);
      return Promise.resolve(2);
    }
  }

  const allowed = parseAllowedHosts(values["allowed-host"]);
  if (!allowed.ok) {
    logError(allowed.error);
    return Promise.resolve(2);
  }

  const registry = registerSessions(files);
  const failed = [...registry.values()].filter((e) => e.failure);
  // 보여줄 수 있는 세션이 하나도 없으면 기동하지 않는다. 일부만 없으면
  // 기동하고 나머지는 그대로 보여준다 (Design "아키텍처").
  if (failed.length === registry.size) {
    logError(failed[0]!.failure!);
    return Promise.resolve(2);
  }

  const cacheDir = values["cache-dir"] ?? defaultCacheDir();
  // 색인 생성은 워커가 백그라운드로 한다 — 기동을 기다리게 하지 않는다
  const search = new SearchIndexClient({
    cacheDir,
    paths: [...registry.values()].map((e) => e.filePath),
  });
  const searchLog = new FileSearchLog(cacheDir, logError);
  const server = createServer(
    createRequestHandler(registry, search, searchLog, cacheDir, allowed.hosts),
  );

  return new Promise<number>((resolve) => {
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        logError(
          `포트 ${port}이 사용 중입니다. \`--port\`로 다른 포트를 지정하세요`,
        );
      } else {
        logError(err.message);
      }
      void search.close().then(() => resolve(2));
    });

    server.listen(port, "127.0.0.1", () => {
      const actual = server.address();
      const boundPort =
        typeof actual === "object" && actual ? actual.port : port;
      log(`http://127.0.0.1:${boundPort}`);
      log(`세션 ${registry.size}개 등록됨 · Ctrl-C로 종료`);
    });

    const shutdown = () => {
      server.close(() => void search.close().then(() => resolve(0)));
      // 열린 keep-alive 연결이 남아 close 콜백이 지연되는 것을 막는다.
      server.closeAllConnections();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
