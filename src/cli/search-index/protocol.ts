/**
 * 메인 스레드와 검색 워커 사이의 메시지. `node:sqlite`를 불러오지 않는다 —
 * 메인 스레드는 이 파일과 client.ts만 본다.
 */
import type { SearchTier } from "../../core/search-text.js";
import type { RelaxedSearch, SearchFilters } from "../../core/types.js";

export interface WorkerInit {
  readonly cacheDir: string;
  /** 이번 `serve`에 등록된 세션 파일 경로 */
  readonly paths: readonly string[];
  /** 쉬는 동안 색인을 맞추는 주기(ms). 없으면 60초, 0이면 맞추지 않는다 */
  readonly idleRefreshMs?: number;
}

export type SearchRequest = SearchRequestBody & {
  /** 메인 스레드가 보낸 시각(`Date.now()`). 워커가 이 요청이 줄 선 동안 하던 일을 가리는 데 쓴다 */
  readonly sentAt?: number;
};

type SearchRequestBody =
  | {
      readonly id: number;
      readonly kind: "all";
      readonly query: string;
      readonly filters: SearchFilters;
    }
  | {
      readonly id: number;
      readonly kind: "one";
      readonly query: string;
      readonly path: string;
      readonly filters: SearchFilters;
    }
  | {
      readonly id: number;
      readonly kind: "relaxed";
      readonly query: string;
      readonly filters: SearchFilters;
    }
  | {
      readonly id: number;
      readonly kind: "excluded";
      readonly query: string;
      readonly filters: SearchFilters;
    };

export interface IndexProgress {
  /** 등록 경로가 모두 이번 기동에서 한 번 이상 동기화를 마쳤는가 */
  readonly ready: boolean;
  readonly indexedSessions: number;
  readonly totalSessions: number;
  readonly failed: readonly {
    readonly path: string;
    readonly reason: string;
  }[];
  readonly suspect: readonly string[];
}

export interface WorkerMatch {
  readonly tier: SearchTier;
  readonly timestamp: string | null;
  readonly uuid: string | null;
  readonly excerpt: string;
}

export interface WorkerSessionHits {
  readonly path: string;
  readonly bestTier: SearchTier;
  readonly latestAt: string | null;
  readonly matchCount: number;
  readonly matches: readonly WorkerMatch[];
}

export type SearchResult =
  | RelaxedResult
  | ExcludedResult
  | {
      readonly kind: "all";
      readonly index: IndexProgress;
      readonly sessions: readonly WorkerSessionHits[];
      readonly truncatedSessions: boolean;
      readonly durationMs: number;
      /** 질의 앞에서 바뀐 파일을 가려 동기화하는 데 쓴 시간(지문 확인 포함)과 동기화한 파일 수 */
      readonly syncMs: number;
      readonly syncedFiles: number;
      /** 이 검색이 워커를 기다리는 동안 워커가 하던 일의 종류별 ms. 요청에 보낸 시각이 없으면 없다 */
      readonly queuedBehind?: Readonly<Record<string, number>> | undefined;
    }
  | {
      readonly kind: "one";
      readonly index: IndexProgress;
      readonly matchCount: number;
      readonly matches: readonly WorkerMatch[];
      /** 종류 조건 때문에 빠진 매치의 수 */
      readonly excludedMatchCount: number;
      readonly durationMs: number;
      readonly syncMs: number;
      readonly syncedFiles: number;
      readonly queuedBehind?: Readonly<Record<string, number>> | undefined;
    };

export type ExcludedResult = {
  readonly kind: "excluded";
  /** 종류 조건 때문에 빠진 매치의 수 */
  readonly excludedMatchCount: number;
  readonly durationMs: number;
};

export type RelaxedResult = {
  readonly kind: "relaxed";
  readonly relaxed: readonly RelaxedSearch[];
  readonly durationMs: number;
};

export type SearchReply =
  | { readonly id: number; readonly result: SearchResult }
  | {
      readonly id: number;
      readonly error: {
        /** unavailable: 색인을 열 수 없음 (Spec "캐시 디렉터리를 만들 수 없음") */
        readonly code: "unavailable" | "failed";
        readonly message: string;
      };
    };
