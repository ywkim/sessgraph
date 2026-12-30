/**
 * 검색 색인 파일 하나를 다루는 동기 계층. 워커 스레드만 이 모듈을 불러온다 —
 * `node:sqlite`는 `serve` 경로에서만 로드한다 (ADR-0008 "향후 기능이 따를 원칙").
 *
 * docs/spec/20261015-1821-search-index.spec.md "색인 파일"·"동기화"·"질의".
 */
import {
  closeSync,
  chmodSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { NO_FILTERS } from "../../core/search-filters.js";
import { findTerm, queryTerms, searchTerms } from "../../core/search-terms.js";
import type { PartialTerm } from "../../core/search-terms.js";
import { extractSearchRows, type SearchTier } from "../../core/search-text.js";
import type { RelaxedSearch, SearchFilters } from "../../core/types.js";
import { bigramQuery, bigramTokens } from "./bigram.js";

const SCHEMA_VERSION = "2";
const FILE_NAME = "search-v1.sqlite";
const TIERS: readonly SearchTier[] = ["conversation", "tool", "meta"];
const READ_CHUNK = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

/** Spec "순위와 상한". */
export const SESSION_MATCH_LIMIT = 1000;
export const SESSIONS_LIMIT = 50;
export const MATCHES_PER_SESSION = 20;
/** 0건일 때 낱말을 하나씩 빼 보는 검색어의 낱말 수 상한 */
const RELAXED_TERMS_LIMIT = 6;

/** Spec "발췌" — 매치 앞뒤 코드 포인트 수. */
const EXCERPT_RADIUS = 120;

export interface StoredMatch {
  readonly tier: SearchTier;
  readonly timestamp: string | null;
  readonly uuid: string | null;
  readonly excerpt: string;
}

export interface PathHits {
  readonly path: string;
  readonly bestTier: SearchTier;
  readonly latestAt: string | null;
  readonly matchCount: number;
  readonly matches: readonly StoredMatch[];
}

export interface FileState {
  readonly path: string;
  readonly failure: string | null;
  /** 대화 레코드가 있는데 대화 텍스트 행이 하나도 없다 (Spec "불변식") */
  readonly suspect: boolean;
}

interface Hit {
  readonly path: string;
  readonly tier: number;
  readonly ts: string | null;
  readonly rowid: number;
}

export interface SearchStoreOptions {
  /** 세션 하나 검색이 쓰는 경로 열 인덱스를 만들고 쓴다. 기본 true. 시험이 FTS 경로와 비교하려고 끈다 */
  readonly pathIndex?: boolean;
  /** 1글자 낱말이 없는 전 세션 검색이 종류·시각·경로를 `rows_content`에서 읽는다. 기본 true. 끄면 FTS 열로 읽는다 */
  readonly directJoin?: boolean;
}

/** `#fromWhere`가 고른 표의 열 이름. `filter*`는 조건에 쓰는 이름이다 */
interface Columns {
  readonly path: string;
  readonly tier: string;
  readonly ts: string;
  readonly rowid: string;
  readonly filterTs: string;
  readonly filterTier: string;
}

const FTS_COLUMNS: Columns = {
  path: "rows.path",
  tier: "rows.tier",
  ts: "rows.ts",
  rowid: "rows.rowid",
  filterTs: "rows.ts",
  filterTier: "rows.tier",
};

/** `rows_content`의 열은 `rows` 선언 순서(c0..c4)다. 단항 `+`의 까닭은 `directOneWhere` */
const CONTENT_COLUMNS: Columns = {
  path: "c.c0",
  tier: "c.c1",
  ts: "c.c3",
  rowid: "c.id",
  filterTs: "+c.c3",
  filterTier: "+c.c1",
};

export class SearchStore {
  readonly #db: DatabaseSync;
  /** `rows_content(c0)` 인덱스가 있어 세션 하나 검색이 그 세션의 행만 훑는다 */
  #pathIndexed = false;

  readonly #directJoin: boolean;

  private constructor(
    db: DatabaseSync,
    pathIndex: boolean,
    directJoin: boolean,
  ) {
    this.#db = db;
    this.#directJoin = directJoin;
    if (pathIndex) this.#ensurePathIndex();
  }

  /**
   * FTS5 내용 테이블의 경로 열(`c0`)에 인덱스를 건다. 열 순서는 `rows` 선언 순서
   * (path, tier, uuid, ts, body = c0..c4)다. 인덱스를 만들지 못하면(다른 프로세스가
   * 쓰는 중 등) 쓰지 않고 FTS 경로로 찾는다 — 색인을 지우지 않는다.
   */
  #ensurePathIndex(): void {
    try {
      this.#db.exec(
        "CREATE INDEX IF NOT EXISTS rows_content_path ON rows_content(c0)",
      );
      this.#pathIndexed = true;
    } catch {
      this.#pathIndexed = false;
    }
  }

  /**
   * 색인 파일을 열거나 만든다. 스키마 버전이 다르거나 SQLite가 파일을 읽지
   * 못하면 지우고 새로 만든다 — 색인은 캐시다 (Spec "기동과 첫 생성").
   * 캐시 디렉터리를 만들 수 없으면 throw한다.
   */
  static open(cacheDir: string, options: SearchStoreOptions = {}): SearchStore {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const file = path.join(cacheDir, FILE_NAME);
    const pathIndex = options.pathIndex ?? true;
    let db: DatabaseSync;
    try {
      db = openValid(file);
    } catch {
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(file + suffix, { force: true });
      }
      db = openValid(file);
    }
    // 인덱스 생성은 파일을 지우고 다시 만드는 경로 밖에서 한다
    return new SearchStore(db, pathIndex, options.directJoin ?? true);
  }

  close(): void {
    this.#db.close();
  }

  /**
   * 파일 하나를 증분 동기화한다. 한 번의 트랜잭션이다 (Spec "동기화").
   * 실패는 throw하지 않고 `files.failure`에 남긴다.
   */
  sync(filePath: string): void {
    let stat;
    try {
      stat = statSync(filePath);
    } catch (err) {
      this.#recordFailure(filePath, (err as Error).message);
      return;
    }
    const db = this.#db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const prev = db
        .prepare(
          "SELECT ino, indexed_offset, conversation_records, conversation_rows FROM files WHERE path = ?",
        )
        .get(filePath) as
        | {
            ino: number;
            indexed_offset: number;
            conversation_records: number;
            conversation_rows: number;
          }
        | undefined;
      let offset = 0;
      let records = 0;
      let convRows = 0;
      if (prev && prev.ino === stat.ino && stat.size >= prev.indexed_offset) {
        offset = prev.indexed_offset;
        records = prev.conversation_records;
        convRows = prev.conversation_rows;
      } else if (prev && prev.indexed_offset > 0) {
        // path는 UNINDEXED라 이 DELETE는 테이블 전체를 훑는다(전체 색인에서 실측 327ms).
        // 행은 indexed_offset 이전 바이트에서만 나오므로(Spec "불변식") 0이면 지울 것이 없다
        const dropBigrams = db.prepare("DELETE FROM bigrams WHERE rowid = ?");
        const stale = db
          .prepare("SELECT rowid FROM rows WHERE path = ?")
          .all(filePath) as { rowid: number }[];
        for (const { rowid } of stale) dropBigrams.run(rowid);
        db.prepare("DELETE FROM rows WHERE path = ?").run(filePath);
        db.prepare("DELETE FROM per_session_seen WHERE path = ?").run(filePath);
      }

      const insertRow = db.prepare(
        "INSERT INTO rows (path, tier, uuid, ts, body) VALUES (?, ?, ?, ?, ?)",
      );
      const insertBigrams = db.prepare(
        "INSERT INTO bigrams (rowid, t) VALUES (?, ?)",
      );
      const markSeen = db.prepare(
        "INSERT OR IGNORE INTO per_session_seen (path, value) VALUES (?, ?)",
      );
      offset = forEachCompleteLine(filePath, offset, stat.size, (line) => {
        const { rows, conversationRecord } = extractSearchRows(line);
        if (conversationRecord) records++;
        for (const row of rows) {
          if (
            row.perSession &&
            markSeen.run(filePath, row.text).changes === 0
          ) {
            continue;
          }
          if (row.tier === "conversation") convRows++;
          const text = storedText(row.text);
          const { lastInsertRowid } = insertRow.run(
            filePath,
            TIERS.indexOf(row.tier),
            row.uuid,
            row.timestamp,
            text,
          );
          const tokens = bigramTokens(text);
          if (tokens !== "") insertBigrams.run(lastInsertRowid, tokens);
        }
      });

      db.prepare(
        `INSERT INTO files (path, ino, indexed_offset, conversation_records, conversation_rows, failure)
         VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT(path) DO UPDATE SET ino = excluded.ino,
           indexed_offset = excluded.indexed_offset,
           conversation_records = excluded.conversation_records,
           conversation_rows = excluded.conversation_rows,
           failure = NULL`,
      ).run(filePath, stat.ino, offset, records, convRows);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      this.#recordFailure(filePath, (err as Error).message);
    }
  }

  /** 등록 경로들의 동기화 상태. 한 번도 동기화하지 않은 경로는 빠진다. */
  states(paths: readonly string[]): FileState[] {
    const get = this.#db.prepare(
      "SELECT failure, conversation_records, conversation_rows FROM files WHERE path = ?",
    );
    const out: FileState[] = [];
    for (const p of paths) {
      const row = get.get(p) as
        | {
            failure: string | null;
            conversation_records: number;
            conversation_rows: number;
          }
        | undefined;
      if (!row) continue;
      out.push({
        path: p,
        failure: row.failure,
        suspect: row.conversation_records > 0 && row.conversation_rows === 0,
      });
    }
    return out;
  }

  /** 전 세션 검색 (Spec "순위와 상한"). `paths` 밖의 행은 보지 않는다. */
  searchAll(
    query: string,
    paths: ReadonlySet<string>,
    filters: SearchFilters = NO_FILTERS,
  ): {
    readonly sessions: PathHits[];
    readonly truncatedSessions: boolean;
  } {
    const byPath = new Map<string, Hit[]>();
    for (const hit of this.#match(query, null, filters)) {
      if (!paths.has(hit.path)) continue;
      let list = byPath.get(hit.path);
      if (!list) byPath.set(hit.path, (list = []));
      list.push(hit);
    }
    const groups = [...byPath.entries()].map(([p, hits]) => {
      hits.sort(compareHits);
      const best = hits[0]!;
      return { path: p, hits, bestTier: best.tier, latestAt: best.ts };
    });
    groups.sort(
      (a, b) =>
        a.bestTier - b.bestTier || compareTsDesc(a.latestAt, b.latestAt),
    );
    const sessions = groups.slice(0, SESSIONS_LIMIT).map((g) => ({
      path: g.path,
      bestTier: TIERS[g.bestTier]!,
      latestAt: g.latestAt,
      matchCount: g.hits.length,
      matches: this.#materialize(g.hits.slice(0, MATCHES_PER_SESSION), query),
    }));
    return {
      sessions,
      truncatedSessions: groups.length > SESSIONS_LIMIT,
    };
  }

  /**
   * 전 세션 검색에서 종류 조건 때문에 빠진 매치의 수 (Spec "제외된 종류의 건수").
   * 흔한 낱말이면 본 검색보다 오래 걸려 검색 응답과 따로 부른다.
   */
  excludedAll(
    query: string,
    paths: ReadonlySet<string>,
    filters: SearchFilters = NO_FILTERS,
  ): number {
    return this.#excludedCount(query, null, filters, paths);
  }

  /**
   * 낱말이 둘 이상인 검색이 0건일 때, 낱말을 하나씩 뺀 검색의 세션 수. 세션이
   * 하나라도 걸리는 것만 세션 수가 많은 순으로 돌려준다. 남은 낱말이 흔하면
   * 수 초가 걸리므로 검색 응답과 따로 부른다.
   */
  relaxedAll(
    query: string,
    paths: ReadonlySet<string>,
    filters: SearchFilters = NO_FILTERS,
  ): RelaxedSearch[] {
    const terms = searchTerms(query);
    if (terms.length < 2 || terms.length > RELAXED_TERMS_LIMIT) return [];
    const out: RelaxedSearch[] = [];
    for (const term of terms) {
      const rest = terms.filter((t) => t !== term).join(" ");
      const { fromWhere, params, col } = this.#fromWhere(rest, null, filters);
      const rows = this.#db
        .prepare(
          `SELECT ${col.path} AS path FROM ${fromWhere} GROUP BY ${col.path}`,
        )
        .all(...params) as unknown as { path: string }[];
      const sessionCount = rows.filter((r) => paths.has(r.path)).length;
      if (sessionCount > 0) out.push({ term, query: rest, sessionCount });
    }
    return out.sort((a, b) => b.sessionCount - a.sessionCount);
  }

  /** 세션 하나 검색 (Spec "순위와 상한"). */
  searchOne(
    query: string,
    filePath: string,
    filters: SearchFilters = NO_FILTERS,
  ): {
    readonly matchCount: number;
    readonly matches: StoredMatch[];
    readonly excludedMatchCount: number;
  } {
    // 직접 질의에서 종류를 일부만 골랐으면 본문을 한 번만 훑는다. 종류 조건 없는 매치를
    // SQLite 안에 만들어 두고 고른 행과 빠진 수를 읽어, 빠진 종류의 행은 JS로 오지 않는다.
    const selected = filters.tiers ?? TIERS;
    const excluded = TIERS.filter((t) => !selected.includes(t));
    const direct =
      excluded.length > 0
        ? this.#directOne(query, filePath, { ...filters, tiers: null })
        : null;
    let hits: Hit[] = [];
    let excludedMatchCount = 0;
    if (direct === null) {
      hits = this.#match(query, filePath, filters);
      excludedMatchCount = this.#excludedCount(query, filePath, filters, null);
    } else {
      const marks = (list: readonly unknown[]) => list.map(() => "?").join();
      const rows = this.#db
        .prepare(
          `WITH m AS MATERIALIZED (SELECT c1 AS tier, c3 AS ts, id FROM rows_content WHERE ${direct.where})
           SELECT ? AS path, tier, ts, id AS rowid, NULL AS excluded FROM m WHERE tier IN (${marks(selected)})
           UNION ALL
           SELECT NULL, NULL, NULL, NULL, COUNT(*) FROM m WHERE tier IN (${marks(excluded)})`,
        )
        .all(
          ...direct.params,
          filePath,
          ...[...selected, ...excluded].map((t) => TIERS.indexOf(t)),
        ) as unknown as (Hit & { excluded: number | null })[];
      for (const row of rows) {
        if (row.excluded === null) hits.push(row);
        else excludedMatchCount = row.excluded;
      }
    }
    hits.sort(compareHits);
    return {
      matchCount: hits.length,
      excludedMatchCount,
      matches: this.#materialize(hits.slice(0, SESSION_MATCH_LIMIT), query),
    };
  }

  /**
   * 종류 조건 때문에 빠진 매치의 수 (Spec "제외된 종류의 건수"). 종류 조건이
   * 없거나 모든 종류를 고른 검색은 0이다. `paths`가 있으면 그 경로의 행만 센다.
   */
  #excludedCount(
    query: string,
    onlyPath: string | null,
    filters: SearchFilters,
    paths: ReadonlySet<string> | null,
  ): number {
    if (filters.tiers === null) return 0;
    const excluded = TIERS.filter((t) => !filters.tiers!.includes(t));
    if (excluded.length === 0) return 0;
    const { fromWhere, params, col } = this.#fromWhere(query, onlyPath, {
      ...filters,
      tiers: excluded,
    });
    // 행 수십만 건을 옮기지 않도록 경로별 개수만 가져온다
    const rows = this.#db
      .prepare(
        `SELECT ${col.path} AS path, COUNT(*) AS n FROM ${fromWhere} GROUP BY ${col.path}`,
      )
      .all(...params) as unknown as { path: string; n: number }[];
    let total = 0;
    for (const row of rows) {
      if (paths === null || paths.has(row.path)) total += row.n;
    }
    return total;
  }

  /** 매치의 위치 정보만 가져온다 — 본문은 반환할 행만 다시 읽는다 (Design "순위"). */
  #match(
    query: string,
    onlyPath: string | null,
    filters: SearchFilters,
  ): Hit[] {
    if (onlyPath !== null) {
      const direct = this.#directOne(query, onlyPath, filters);
      if (direct !== null) {
        return this.#db
          .prepare(
            `SELECT c0 AS path, c1 AS tier, c3 AS ts, id AS rowid FROM rows_content WHERE ${direct.where}`,
          )
          .all(...direct.params) as unknown as Hit[];
      }
    }
    const { fromWhere, params, col } = this.#fromWhere(
      query,
      onlyPath,
      filters,
    );
    return this.#db
      .prepare(
        `SELECT ${col.path} AS path, ${col.tier} AS tier, ${col.ts} AS ts, ${col.rowid} AS rowid FROM ${fromWhere}`,
      )
      .all(...params) as unknown as Hit[];
  }

  /** 경로 인덱스가 있고 낱말이 `LIKE`로 같은 결과를 낼 때만 직접 질의 조건을 돌려준다. */
  #directOne(
    query: string,
    filePath: string,
    filters: SearchFilters,
  ): { where: string; params: (string | number)[] } | null {
    return this.#pathIndexed ? directOneWhere(query, filePath, filters) : null;
  }

  /**
   * 검색어의 낱말을 길이별 질의 경로(3글자 이상·2글자·1글자)로 나눠 모두 든 행을
   * 찾고, 검색 조건을 이은 `FROM … WHERE …` 조각.
   */
  #fromWhere(
    query: string,
    onlyPath: string | null,
    filters: SearchFilters,
  ): { fromWhere: string; params: (string | number)[]; col: Columns } {
    const trigramPhrases: string[] = [];
    const bigramTokens: string[] = [];
    const likes: string[] = [];
    // 덜 친 마지막 글자: 2글자 색인에서 가능한 쌍을 한꺼번에 묻고, 앞부분이 2글자 이상이면
    // 앞부분도 색인에서 찾은 뒤 본문에서 이어지는지 거른다
    const globs: string[] = [];
    for (const { term: typed, partial } of queryTerms(query)) {
      let term = typed;
      if (partial !== null) {
        bigramTokens.push(partialBigrams(partial));
        if (codePointLength(partial.prefix) === 1) continue;
        term = partial.prefix;
        globs.push(partialGlob(partial));
      }
      const len = codePointLength(term);
      const token = len === 2 ? bigramQuery(term) : null;
      if (len >= 3) trigramPhrases.push(`"${term.replaceAll('"', '""')}"`);
      else if (token !== null) bigramTokens.push(token);
      else likes.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    // FTS 열 하나를 읽으면 본문까지 읽는다. 내용 테이블은 앞쪽 열만 읽으면 된다.
    // 1글자 낱말은 본문을 어차피 읽고, 세션 하나 검색은 FTS의 경로 조건을 그대로 둔다
    const direct =
      this.#directJoin &&
      onlyPath === null &&
      likes.length === 0 &&
      (trigramPhrases.length > 0 || bigramTokens.length > 0);
    const col = direct ? CONTENT_COLUMNS : FTS_COLUMNS;
    // FTS5는 공백으로 이은 구(phrase)와 토큰을 모두 든 행만 돌려준다
    const params: (string | number)[] = [];
    const where: string[] = [];
    let from: string;
    // CROSS JOIN은 MATCH를 하는 FTS 표를 바깥 반복으로 고정한다
    const join = (fts: string) =>
      direct ? `${fts} CROSS JOIN rows_content c ON c.id = ${fts}.rowid` : fts;
    if (trigramPhrases.length > 0) {
      from = join("rows");
      where.push("rows MATCH ?");
      params.push(trigramPhrases.join(" "));
      if (bigramTokens.length > 0) {
        // `IN (SELECT …)`는 서브쿼리를 통째로 만들어 trigram이 0건으로 좁혀도 2글자
        // 낱말의 모든 행(`pr`은 수십만)을 훑는다. 좁혀진 행마다 rowid로 조회한다
        where.push(
          "EXISTS (SELECT 1 FROM bigrams WHERE bigrams.rowid = rows.rowid AND bigrams MATCH ?)",
        );
        params.push(bigramTokens.join(" AND "));
      }
    } else if (bigramTokens.length > 0) {
      // 2글자는 보조 색인에서 토큰을 찾고 rowid로 행을 잇는다
      from = direct
        ? join("bigrams")
        : "bigrams JOIN rows ON rows.rowid = bigrams.rowid";
      where.push("bigrams MATCH ?");
      params.push(bigramTokens.join(" AND "));
    } else {
      from = "rows";
    }
    for (const like of likes) {
      where.push("rows.body LIKE ? ESCAPE '\\'");
      params.push(like);
    }
    for (const glob of globs) {
      where.push(`lower(${direct ? "c.c4" : "rows.body"}) GLOB ?`);
      params.push(glob);
    }
    from = `${from} WHERE ${where.join(" AND ")}`;
    // 세 질의 경로가 같은 조건을 붙인다. ts가 null인 행은 날짜 조건에서 빠진다
    const clauses: string[] = [];
    if (filters.since !== null) {
      clauses.push(`${col.filterTs} >= ?`);
      params.push(filters.since);
    }
    if (filters.until !== null) {
      clauses.push(`${col.filterTs} < ?`);
      params.push(filters.until);
    }
    if (filters.tiers !== null) {
      clauses.push(
        `${col.filterTier} IN (${filters.tiers.map(() => "?").join(", ")})`,
      );
      params.push(...filters.tiers.map((t) => TIERS.indexOf(t)));
    }
    if (onlyPath !== null) {
      clauses.push("rows.path = ?");
      params.push(onlyPath);
    }
    const pathClause = clauses.map((c) => ` AND ${c}`).join("");
    return { fromWhere: `${from}${pathClause}`, params, col };
  }

  #materialize(hits: readonly Hit[], query: string): StoredMatch[] {
    const get = this.#db.prepare("SELECT uuid, body FROM rows WHERE rowid = ?");
    return hits.map((hit) => {
      const row = get.get(hit.rowid) as { uuid: string | null; body: string };
      return {
        tier: TIERS[hit.tier]!,
        timestamp: hit.ts,
        uuid: row.uuid,
        excerpt: excerptOf(row.body, query),
      };
    });
  }

  #recordFailure(filePath: string, reason: string): void {
    this.#db
      .prepare(
        `INSERT INTO files (path, ino, indexed_offset, conversation_records, conversation_rows, failure)
         VALUES (?, 0, 0, 0, 0, ?)
         ON CONFLICT(path) DO UPDATE SET failure = excluded.failure`,
      )
      .run(filePath, reason);
  }
}

function openValid(file: string): DatabaseSync {
  // SQLite는 -wal·-shm을 본 파일과 같은 권한으로 만든다. 처음부터 소유자 전용으로 만든다
  closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    const hasMeta = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
      )
      .get();
    if (!hasMeta) {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE files (
          path TEXT PRIMARY KEY,
          ino INTEGER NOT NULL,
          indexed_offset INTEGER NOT NULL,
          conversation_records INTEGER NOT NULL,
          conversation_rows INTEGER NOT NULL,
          failure TEXT
        );
        CREATE TABLE per_session_seen (path TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (path, value));
        CREATE VIRTUAL TABLE rows USING fts5(
          path UNINDEXED, tier UNINDEXED, uuid UNINDEXED, ts UNINDEXED, body,
          tokenize = 'trigram'
        );
        CREATE VIRTUAL TABLE bigrams USING fts5(
          t, content = '', contentless_delete = 1, detail = none,
          tokenize = 'unicode61'
        );
      `);
      db.prepare(
        "INSERT INTO meta (key, value) VALUES ('schema_version', ?)",
      ).run(SCHEMA_VERSION);
    }
    const version = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (version?.value !== SCHEMA_VERSION) {
      throw new Error(
        `색인 스키마 버전이 다릅니다: ${version?.value ?? "없음"}`,
      );
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * `start`부터 `end`까지 개행으로 끝나는 줄만 넘기고, 마지막으로 처리한 개행의
 * 다음 바이트를 돌려준다. 개행 없는 마지막 조각은 다음 동기화로 미룬다.
 */
function forEachCompleteLine(
  filePath: string,
  start: number,
  end: number,
  onLine: (line: string) => void,
): number {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    let pos = start;
    let consumed = start;
    let carry: Buffer[] = [];
    while (pos < end) {
      const n = readSync(fd, buf, 0, Math.min(READ_CHUNK, end - pos), pos);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      let from = 0;
      let idx: number;
      while ((idx = chunk.indexOf(NEWLINE, from)) !== -1) {
        const part = chunk.subarray(from, idx);
        const line =
          carry.length === 0
            ? part.toString("utf8")
            : Buffer.concat([...carry, part]).toString("utf8");
        carry = [];
        onLine(line);
        consumed = pos + idx + 1;
        from = idx + 1;
      }
      if (from < n) carry.push(Buffer.from(chunk.subarray(from)));
      pos += n;
    }
    return consumed;
  } finally {
    closeSync(fd);
  }
}

/**
 * `rows.body`가 실제로 저장하는 글자. SQLite는 텍스트를 첫 NUL 앞까지만 저장하고
 * (바이너리 덤프를 찍은 도구 결과), 짝이 없는 서로게이트는 U+FFFD로 바꿔 저장한다.
 * 보조 색인이 저장본과 다른 글자를 보면 두 검색의 답이 갈리므로 저장 전에 맞춘다.
 */
function storedText(text: string): string {
  const nul = text.indexOf("\u0000");
  return (nul === -1 ? text : text.slice(0, nul)).replace(
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
    "\ufffd",
  );
}

/** 정렬 키 `(tier 오름차순, ts 내림차순)`, ts가 null이면 같은 등급의 맨 뒤. */
function compareHits(a: Hit, b: Hit): number {
  return a.tier - b.tier || compareTsDesc(a.ts, b.ts) || b.rowid - a.rowid;
}

function compareTsDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? 1 : -1;
}

/**
 * 세션 하나 검색의 조건(`rows_content` 열 이름). FTS의 `path` 열은 인덱스가 없어 한 세션을
 * 찾아도 매치가 있는 모든 행의 경로를 읽는다. 내용 테이블의 경로 인덱스(`c0`)로 그 세션의
 * 행만 고르고 낱말마다 `LIKE`로 거른다. `LIKE`는 ASCII만 대소문자를 접으므로 대소문자가 있는
 * 비ASCII 글자가 든 낱말이면 null이라 FTS 경로로 찾는다.
 *
 * `c0` 말고 인덱스를 탈 수 있는 열(`c1`·`c3`)에는 단항 `+`를 붙여 인덱스 후보에서 뺀다.
 * 지금 계획을 바꾸는 것은 `+c1`이다. 통계가 없는 플래너는 `c3` 범위보다 `c0` 등호를 먼저
 * 고르므로 `+c3`는 통계(`ANALYZE`)가 생길 때를 대비한 것이다.
 * `rows_content`에 인덱스가 더 있으면 플래너가 그쪽을 골라 같은 질의가 수십 배 느려진 적이
 * 있다(종류 인덱스를 고르면 0.09초가 5.8초). `INDEXED BY`는 쓰지 않는다 — 인덱스가 없으면
 * 오류가 나는 마지막 수단이고, 단항 `+`는 인덱스가 없어도 질의가 돈다.
 */
export function directOneWhere(
  query: string,
  filePath: string,
  filters: SearchFilters,
): { where: string; params: (string | number)[] } | null {
  const terms = searchTerms(query);
  if (terms.some(hasCasedNonAscii)) return null;
  const where = ["c0 = ?"];
  const params: (string | number)[] = [filePath];
  for (const { term, partial } of queryTerms(query)) {
    where.push("c4 LIKE ? ESCAPE '\\'");
    const literal = partial?.prefix ?? term;
    params.push(`%${literal.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (partial !== null) {
      where.push("lower(c4) GLOB ?");
      params.push(partialGlob(partial));
    }
  }
  if (filters.since !== null) {
    where.push("+c3 >= ?");
    params.push(filters.since);
  }
  if (filters.until !== null) {
    where.push("+c3 < ?");
    params.push(filters.until);
  }
  if (filters.tiers !== null) {
    where.push(`+c1 IN (${filters.tiers.map(() => "?").join(", ")})`);
    params.push(...filters.tiers.map((t) => TIERS.indexOf(t)));
  }
  return { where: where.join(" AND "), params };
}

/** ASCII가 아니면서 대소문자가 있는 글자가 든 문자열. 한글·한자·숫자는 해당하지 않는다. */
function hasCasedNonAscii(term: string): boolean {
  for (const ch of term) {
    if (ch.charCodeAt(0) > 0x7f && ch.toLowerCase() !== ch.toUpperCase()) {
      return true;
    }
  }
  return false;
}

/** 앞부분의 마지막 글자와 다음 글자 후보가 이어진 2글자 토큰들의 `OR` 식. */
function partialBigrams({ prefix, jamo, first, last }: PartialTerm): string {
  const before = prefix.slice(-1);
  const tokens = [bigramQuery(before + jamo)!];
  for (let c = first.charCodeAt(0); c <= last.charCodeAt(0); c++) {
    tokens.push(bigramQuery(before + String.fromCharCode(c))!);
  }
  return `(${tokens.join(" OR ")})`;
}

/** `lower(본문)`에 거는 `GLOB` 패턴: 앞부분 뒤에 그 자음이나 그 자음으로 시작하는 음절. */
function partialGlob({ prefix, jamo, first, last }: PartialTerm): string {
  const literal = prefix.toLowerCase().replace(/[*?[]/g, "[$&]");
  return `*${literal}[${first}-${last}${jamo}]*`;
}

function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Spec "발췌" — 본문에서 가장 먼저 나오는 낱말 앞뒤 120 코드 포인트, 잘린 쪽에 `…`. */
export function excerptOf(body: string, query: string): string {
  const lowered = body.toLowerCase();
  let at = -1;
  let matchLength = 0;
  if (lowered.length === body.length) {
    for (const term of queryTerms(query)) {
      const i = findTerm(lowered, term);
      if (i !== -1 && (at === -1 || i < at)) {
        at = i;
        matchLength = term.term.length;
      }
    }
  }
  if (at === -1) {
    const end = advance(body, 0, EXCERPT_RADIUS * 2);
    return body.slice(0, end) + (end < body.length ? "…" : "");
  }
  const start = retreat(body, at, EXCERPT_RADIUS);
  const matchEnd = at + matchLength;
  const end = advance(body, matchEnd, EXCERPT_RADIUS);
  return (
    (start > 0 ? "…" : "") +
    body.slice(start, end) +
    (end < body.length ? "…" : "")
  );
}

/** `from`에서 코드 포인트 `count`개 뒤의 UTF-16 위치. */
function advance(s: string, from: number, count: number): number {
  let i = from;
  for (let k = 0; k < count && i < s.length; k++) {
    i += isHighSurrogate(s.charCodeAt(i)) && i + 1 < s.length ? 2 : 1;
  }
  return i;
}

/** `from`에서 코드 포인트 `count`개 앞의 UTF-16 위치. */
function retreat(s: string, from: number, count: number): number {
  let i = from;
  for (let k = 0; k < count && i > 0; k++) {
    i -=
      i >= 2 &&
      isLowSurrogate(s.charCodeAt(i - 1)) &&
      isHighSurrogate(s.charCodeAt(i - 2))
        ? 2
        : 1;
  }
  return i;
}

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}
