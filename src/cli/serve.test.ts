import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildIndexDetailed } from "../core/build-index.js";
import {
  ISSUED_SEARCH_LIMIT,
  createRequestHandler,
  isStale,
  parseAllowedHosts,
  registerSessions,
  runServe,
  sessionIdOf,
} from "./serve.js";
import { SearchIndexClient } from "./search-index/client.js";
import { FileSearchLog } from "./search-log.js";
import type { SearchLog, SearchLogEvent } from "./search-log.js";
import type {
  IndexResult,
  NodeBody,
  ExcludedResponse,
  RelaxedResponse,
  SearchResponse,
  SegmentDetail,
  SessionSearchResponse,
  SessionSummary,
} from "../core/types.js";

// `--cache-dir` 없이 runServe를 띄우는 시험이 사용자의 실제 색인(~/.cache/sessgraph)을
// 열고 시험 픽스처를 그 색인에 동기화하지 않게 한다
const privateCacheHome = mkdtempSync(
  path.join(tmpdir(), "sessgraph-serve-xdg-"),
);
process.env.XDG_CACHE_HOME = privateCacheHome;
after(() => rmSync(privateCacheHome, { recursive: true, force: true }));

const fixturesDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "test",
  "fixtures",
);

const U = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/**
 * 픽스처 하나를 임시 디렉터리로 복사한 뒤 그 파일을 세션 하나로 등록해
 * 서버를 띄운다. 포트 0으로 바인딩해 테스트끼리 포트를 다투지 않게 한다.
 * `body`에는 base URL, 임시 파일 경로, 세션 id가 전달된다.
 */
async function withServer(
  fixture: string,
  body: (base: string, file: string, id: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-serve-"));
  const file = path.join(dir, "session.jsonl");
  copyFileSync(path.join(fixturesDir, `${fixture}.anon.jsonl`), file);

  const registry = registerSessions([file]);
  const id = sessionIdOf(file);
  const server: Server = createServer(createRequestHandler(registry));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await body(`http://127.0.0.1:${port}`, file, id);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("serve: /api/sessions는 등록된 세션을 나열한다", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    const res = await fetch(`${base}/api/sessions`);
    assert.equal(res.status, 200);
    const sessions = (await res.json()) as SessionSummary[];
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.id, id);
    assert.equal(sessions[0]!.status, "unread");
    assert.equal(sessions[0]!.failure, null);
    assert.equal(sessions[0]!.filteredNodeCount, null);
    assert.equal(typeof sessions[0]!.firstTimestamp, "string");
  });
});

test("serve: 세션을 처음 열면(index 요청) status가 ready로 바뀐다", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    await fetch(`${base}/api/session/${id}/index`);
    const res = await fetch(`${base}/api/sessions`);
    const sessions = (await res.json()) as SessionSummary[];
    assert.equal(sessions[0]!.status, "ready");
    assert.equal(typeof sessions[0]!.filteredNodeCount, "number");
  });
});

test("serve: 알 수 없는 세션 id는 404", async () => {
  await withServer("compact-split", async (base) => {
    const res = await fetch(`${base}/api/session/deadbeef0000/index`);
    assert.equal(res.status, 404);
  });
});

test("serve: /api/session/:id/index는 inspect와 같은 IndexResult를 돌려준다", async () => {
  await withServer("compact-split", async (base, file, id) => {
    const res = await fetch(`${base}/api/session/${id}/index`);
    assert.equal(res.status, 200);
    const served = (await res.json()) as IndexResult;
    const direct = buildIndexDetailed(file).index;
    assert.equal(served.nodeCount, direct.nodeCount);
    assert.deepEqual(
      served.segments.map((s) => s.rootUuid),
      direct.segments.map((s) => s.rootUuid),
    );
  });
});

test("serve: /api/session/:id/segment/:root는 노드 목록과 재연결 명령어를 준다", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    const res = await fetch(`${base}/api/session/${id}/segment/${U(3)}`);
    assert.equal(res.status, 200);
    const detail = (await res.json()) as SegmentDetail;
    assert.deepEqual(
      detail.nodes.map((n) => n.uuid),
      [U(3), U(4), U(5)],
    );
    assert.equal(detail.suggestedParentSource, "inferred");
    assert.ok(detail.suggestedReattachCommand?.includes(`--parent ${U(2)}`));
  });
});

test("serve: 존재하지 않는 세그먼트 root는 404", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    const res = await fetch(`${base}/api/session/${id}/segment/${U(99)}`);
    assert.equal(res.status, 404);
  });
});

test("serve: /api/session/:id/body는 원본 JSONL 한 줄을 그대로 돌려준다", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    const res = await fetch(`${base}/api/session/${id}/body?uuid=${U(4)}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as NodeBody;
    assert.equal(body.uuid, U(4));
    assert.equal((JSON.parse(body.raw) as { uuid: string }).uuid, U(4));
  });
});

test("serve: 인덱스에 없는 uuid는 404", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    const res = await fetch(`${base}/api/session/${id}/body?uuid=${U(99)}`);
    assert.equal(res.status, 404);
  });
});

test("serve: 기동 후 원본이 통째로 바뀌면 /api/session/:id/body는 새 인덱스 기준으로 404를 낸다", async () => {
  await withServer("compact-split", async (base, file, id) => {
    // 파일을 완전히 다른(하지만 유효한) 세션으로 갈아엎는다. 낡은 인덱스
    // 기준으로 존재하던 uuid가 재인덱싱 후에는 없으므로, 엉뚱한 본문을
    // 돌려주는 대신 "찾을 수 없음"이 정확한 답이다.
    await fetch(`${base}/api/session/${id}/index`); // 최초 인덱싱
    writeFileSync(
      file,
      `{"uuid":"x","parentUuid":null,"type":"user","timestamp":"2026-01-01T00:00:00.000Z"}\n`,
    );
    const res = await fetch(`${base}/api/session/${id}/body?uuid=${U(4)}`);
    assert.equal(res.status, 404);
  });
});

test("serve: reattach로 원본이 바뀌면 /api/session/:id/index가 재인덱싱된 최신 구조를 200으로 돌려준다", async () => {
  await withServer("compact-split", async (base, file, id) => {
    const beforeRes = await fetch(`${base}/api/session/${id}/index`);
    assert.equal(beforeRes.status, 200);
    const before = (await beforeRes.json()) as IndexResult;
    assert.equal(before.segments.length, 2);

    // 세 번째 노드(끊김 지점)를 첫 번째 노드에 실제로 재연결한다 —
    // `reattach` CLI가 하는 것과 같은 변경(부모 필드만 교체). 재연결 결과
    // 두 조각이 하나로 합쳐진다.
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        `"uuid":"${U(3)}","parentUuid":null`,
        `"uuid":"${U(3)}","parentUuid":"${U(1)}"`,
      ),
    );

    const afterRes = await fetch(`${base}/api/session/${id}/index`);
    assert.equal(afterRes.status, 200, "409로 막히지 않고 재인덱싱되어야 함");
    const after = (await afterRes.json()) as IndexResult;
    assert.equal(after.segments.length, 1);
  });
});

test("serve: reattach로 원본이 바뀌면 낡은 세그먼트 root는 /api/session/:id/segment에서 404가 된다", async () => {
  await withServer("compact-split", async (base, file, id) => {
    const before = await fetch(`${base}/api/session/${id}/segment/${U(3)}`);
    assert.equal(before.status, 200);

    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        `"uuid":"${U(3)}","parentUuid":null`,
        `"uuid":"${U(3)}","parentUuid":"${U(1)}"`,
      ),
    );

    // U(3)은 재연결로 더 이상 세그먼트 root가 아니다 — 재인덱싱된
    // 최신 구조 기준으로 정확히 404여야 한다("낡은 200"이 아니라).
    const after = await fetch(`${base}/api/session/${id}/segment/${U(3)}`);
    assert.equal(after.status, 404);
  });
});

test("serve: append만 발생해도 409 없이 200 + 노드 수 증가를 반영한다", async () => {
  // 이 PR(#34)의 존재 이유가 바로 이 시나리오다 — reattach 같은 필드
  // 치환이 아니라 진행 중인 세션의 순수 append. mutation 케이스(위
  // 테스트들)가 더 어려운 케이스라 append가 별도로 실패할 이유는 없어
  // 보이지만, 이 시나리오를 검증하는 자동 회귀 테스트가 없으면 나중에
  // `ensureFresh`를 리팩터링하다 조용히 다시 깨뜨려도 CI가 못
  // 잡는다(2026-09-03 리뷰).
  await withServer("compact-split", async (base, file, id) => {
    const before = (await (
      await fetch(`${base}/api/session/${id}/index`)
    ).json()) as IndexResult;

    appendFileSync(
      file,
      JSON.stringify({
        uuid: U(6),
        parentUuid: U(5),
        type: "user",
        timestamp: "2026-01-01T00:00:00.000Z",
      }) + "\n",
    );

    const afterRes = await fetch(`${base}/api/session/${id}/index`);
    assert.equal(afterRes.status, 200);
    const after = (await afterRes.json()) as IndexResult;
    assert.equal(after.nodeCount, before.nodeCount + 1);
  });
});

const convLine = (uuid: string, parent: string | null, text: string) =>
  JSON.stringify({
    type: "user",
    uuid,
    parentUuid: parent,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { content: text },
  }) + "\n";

/**
 * 합성 세션들로 검색 색인이 붙은 서버를 띄우고, 백그라운드 색인이 끝날 때까지
 * 기다린 뒤 `body`를 부른다. 익명화 픽스처에는 본문이 없어 합성 파일을 쓴다.
 */
async function withSearchServer(
  files: readonly string[],
  body: (base: string) => Promise<void>,
  cacheDir = path.join(
    mkdtempSync(path.join(tmpdir(), "sessgraph-cache-")),
    "c",
  ),
  searchLog: SearchLog | null = null,
): Promise<void> {
  const registry = registerSessions(files);
  const search = new SearchIndexClient({ cacheDir, paths: [...files] });
  const server = createServer(
    createRequestHandler(registry, search, searchLog),
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 200; i++) {
      const res = await fetch(`${base}/api/search?q=zzzq`);
      if (res.status !== 200) break;
      if (((await res.json()) as SearchResponse).index.ready) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await body(base);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await search.close();
  }
}

function sessionFile(name: string, content: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-serve-"));
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

test("serve: /api/session/:id/search는 등급·시각과 조각 귀속을 돌려준다", async () => {
  const file = sessionFile(
    "s.jsonl",
    convLine(U(1), null, "first needle") + convLine(U(2), U(1), "no match"),
  );
  await withSearchServer([file], async (base) => {
    const res = await fetch(
      `${base}/api/session/${sessionIdOf(file)}/search?q=needle`,
    );
    assert.equal(res.status, 200);
    const r = (await res.json()) as SessionSearchResponse;
    assert.equal(r.query, "needle");
    assert.equal(r.matchCount, 1);
    assert.equal(r.truncated, false);
    assert.equal(r.index.ready, true);
    assert.deepEqual(r.matches, [
      {
        tier: "conversation",
        timestamp: "2026-01-01T00:00:00.000Z",
        excerpt: "first needle",
        uuid: U(1),
        attribution: {
          kind: "segment",
          uuid: U(1),
          segmentRootUuid: U(1),
          lineNo: 1,
        },
      },
    ]);
  });
});

test("serve: 검색어가 없거나 1,000 코드 포인트를 넘으면 400", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "x"));
  await withSearchServer([file], async (base) => {
    const id = sessionIdOf(file);
    assert.equal((await fetch(`${base}/api/session/${id}/search`)).status, 400);
    assert.equal((await fetch(`${base}/api/search?q=`)).status, 400);
    const long = encodeURIComponent("가".repeat(1001));
    const tooLong = await fetch(`${base}/api/search?q=${long}`);
    assert.equal(tooLong.status, 400);
    assert.deepEqual(await tooLong.json(), { error: "검색어가 너무 깁니다" });
    const ok = encodeURIComponent("가".repeat(1000));
    assert.equal((await fetch(`${base}/api/search?q=${ok}`)).status, 200);
  });
});

test("serve: /api/search/relaxed는 낱말 하나를 뺀 검색의 세션 수를 돌려주고 검색어를 검증한다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "renew certificate"));
  const b = sessionFile("b.jsonl", convLine(U(2), null, "renew payment"));
  await withSearchServer([a, b], async (base) => {
    const res = await fetch(
      `${base}/api/search/relaxed?q=${encodeURIComponent("renew certificate payment")}`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as RelaxedResponse;
    assert.equal(body.query, "renew certificate payment");
    assert.deepEqual(body.relaxed, [
      { term: "certificate", query: "renew payment", sessionCount: 1 },
      { term: "payment", query: "renew certificate", sessionCount: 1 },
    ]);
    assert.equal((await fetch(`${base}/api/search/relaxed?q=`)).status, 400);
    assert.equal(
      (await fetch(`${base}/api/search/relaxed?q=renew&tiers=bad`)).status,
      400,
    );
  });
});

test("serve: /api/search는 빠진 종류의 건수를 싣지 않고 /api/search/excluded가 따로 센다", async () => {
  const tool =
    JSON.stringify({
      type: "assistant",
      uuid: U(2),
      parentUuid: U(1),
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        content: [
          { type: "tool_use", id: "x", input: { command: "grep needle" } },
        ],
      },
    }) + "\n";
  const file = sessionFile(
    "s.jsonl",
    convLine(U(1), null, "needle talk") + tool,
  );
  await withSearchServer([file], async (base) => {
    const search = await fetch(
      `${base}/api/search?q=needle&tiers=conversation`,
    );
    const found = (await search.json()) as Record<string, unknown>;
    assert.equal("excludedMatchCount" in found, false);
    const res = await fetch(
      `${base}/api/search/excluded?q=needle&tiers=conversation`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as ExcludedResponse;
    assert.equal(body.query, "needle");
    assert.equal(body.excludedMatchCount, 1);
    // 종류 조건이 없으면 빠진 것이 없다
    const all = await fetch(`${base}/api/search/excluded?q=needle`);
    assert.equal(
      ((await all.json()) as ExcludedResponse).excludedMatchCount,
      0,
    );
    assert.equal((await fetch(`${base}/api/search/excluded?q=`)).status, 400);
    assert.equal(
      (await fetch(`${base}/api/search/excluded?q=needle&tiers=bad`)).status,
      400,
    );
  });
});

test("serve: 알 수 없는 세션 id의 검색은 404", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "x"));
  await withSearchServer([file], async (base) => {
    const res = await fetch(`${base}/api/session/deadbeef0000/search?q=x`);
    assert.equal(res.status, 404);
  });
});

test("serve: /api/search는 귀속하지 않고 uuid를 돌려주며, 실패 세션을 index.failed에 알린다", async () => {
  const good = sessionFile("good.jsonl", convLine(U(1), null, "needle a"));
  // parentUuid 필드가 전혀 없으면 세션 인덱스 구축이 실패한다(ADR-0004)
  const noParent = sessionFile(
    "noparent.jsonl",
    JSON.stringify({
      type: "user",
      uuid: U(2),
      timestamp: "2026-01-02T00:00:00.000Z",
      message: { content: "needle b" },
    }) + "\n",
  );
  const missing = path.join(path.dirname(good), "missing.jsonl");
  await withSearchServer([good, noParent, missing], async (base) => {
    const res = await fetch(`${base}/api/search?q=needle`);
    assert.equal(res.status, 200);
    const r = (await res.json()) as SearchResponse;
    assert.deepEqual(
      r.sessions.map((s) => [s.sessionId, s.matches]),
      [
        [
          sessionIdOf(noParent),
          [
            {
              tier: "conversation",
              timestamp: "2026-01-02T00:00:00.000Z",
              excerpt: "needle b",
              uuid: U(2),
            },
          ],
        ],
        [
          sessionIdOf(good),
          [
            {
              tier: "conversation",
              timestamp: "2026-01-01T00:00:00.000Z",
              excerpt: "needle a",
              uuid: U(1),
            },
          ],
        ],
      ],
    );
    assert.equal(r.truncatedSessions, false);
    assert.equal(r.index.totalSessions, 3);
    // 세션 인덱스를 만들지 않으므로 noParent의 인덱스 실패는 여기 나오지 않는다
    assert.deepEqual(
      r.index.failed.map((f) => f.sessionId),
      [sessionIdOf(missing)],
    );

    // 세션 하나 검색은 귀속하고, 인덱스 구축 실패는 none + index.failed
    const one = (await (
      await fetch(
        `${base}/api/session/${sessionIdOf(noParent)}/search?q=needle`,
      )
    ).json()) as SessionSearchResponse;
    assert.deepEqual(
      one.matches.map((m) => m.attribution),
      [{ kind: "none" }],
    );
    assert.match(
      one.index.failed.find((f) => f.sessionId === sessionIdOf(noParent))!
        .reason,
      /parentUuid 필드가 전혀 없습니다/,
    );
  });
});

test("serve: /api/session/:id/attribution은 uuid 하나가 속한 조각을 돌려준다", async () => {
  const file = sessionFile(
    "s.jsonl",
    convLine(U(1), null, "root") + convLine(U(2), U(9), "orphan child"),
  );
  await withSearchServer([file], async (base) => {
    const id = sessionIdOf(file);
    const get = async (query: string) => {
      const res = await fetch(`${base}/api/session/${id}/attribution${query}`);
      const body: unknown = await res.json();
      return { status: res.status, body };
    };
    assert.deepEqual(await get(`?uuid=${U(1)}`), {
      status: 200,
      body: { kind: "segment", uuid: U(1), segmentRootUuid: U(1), lineNo: 1 },
    });
    assert.deepEqual((await get(`?uuid=${U(2)}`)).body, {
      kind: "orphan",
      uuid: U(2),
      lineNo: 2,
    });
    assert.deepEqual((await get(`?uuid=${U(7)}`)).body, {
      kind: "unindexed",
      uuid: U(7),
    });
    assert.deepEqual(await get(""), {
      status: 400,
      body: { error: "uuid가 필요합니다" },
    });
    const unknown = await fetch(
      `${base}/api/session/deadbeef0000/attribution?uuid=${U(1)}`,
    );
    assert.equal(unknown.status, 404);
  });
});

test("serve: 검색과 결과에서 누른 귀속 요청을 검색 기록에 남긴다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const b = sessionFile("b.jsonl", convLine(U(2), null, "needle two"));
  const events: unknown[] = [];
  const log: SearchLog = { record: (e) => void events.push(e) };
  await withSearchServer(
    [a, b],
    async (base) => {
      events.length = 0;
      const all = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      const idB = sessionIdOf(b);
      const one: unknown = await (
        await fetch(`${base}/api/session/${idB}/search?q=two`)
      ).json();
      await fetch(
        `${base}/api/session/${idB}/attribution?uuid=${U(2)}&q=needle&rank=2`,
      );
      // 결과에서 눌러 온 것이 아닌 귀속 요청(새로 고침)은 남기지 않는다
      await fetch(`${base}/api/session/${idB}/attribution?uuid=${U(2)}`);

      // 전 세션 검색만 id를 갖고, 그 id는 응답에도 있다
      assert.match(all.searchId, /^[0-9a-f]{16}$/);
      assert.deepEqual(
        events.map((e) => (e as { searchId?: string }).searchId),
        [all.searchId, undefined, undefined],
      );

      // 검색 줄은 시간을 나눠 남긴다: 동기화 ≤ 워커 ≤ 전체
      for (const e of events.filter(
        (e) => (e as { kind?: string }).kind === "search",
      )) {
        const t = e as {
          durationMs: number;
          workerMs: number;
          syncMs: number;
          syncedFiles: number;
          queuedBehind: Record<string, number>;
        };
        assert.ok(t.syncMs >= 0 && t.syncMs <= t.workerMs);
        assert.ok(t.workerMs <= t.durationMs);
        assert.ok(Number.isInteger(t.syncedFiles) && t.syncedFiles >= 0);
        // 워커를 기다린 시간은 줄마다 있고, 그 합은 워커 밖에서 쓴 시간을 넘지 않는다
        const behind = Object.values(t.queuedBehind).reduce((a, b) => a + b, 0);
        assert.ok(behind <= t.durationMs - t.workerMs + 10);
      }
      // 기다린 시간은 기록에만 남기고 응답에는 싣지 않는다
      assert.ok(!("queuedBehind" in all));
      assert.ok(!("queuedBehind" in (one as object)));

      const strip = ({
        durationMs: _d,
        workerMs: _w,
        syncMs: _m,
        syncedFiles: _f,
        queuedBehind: _q,
        searchId: _s,
        ...rest
      }: Record<string, unknown>) => rest;
      assert.deepEqual(
        events.map((e) => strip(e as Record<string, unknown>)),
        [
          {
            kind: "search",
            query: "needle",
            filters: { since: null, until: null, tiers: null },
            sessionId: null,
            results: all.sessions.map((s) => s.sessionId),
            matchCount: 2,
            indexReady: true,
          },
          {
            kind: "search",
            query: "two",
            filters: { since: null, until: null, tiers: null },
            sessionId: idB,
            results: [],
            matchCount: 1,
            indexReady: true,
          },
          {
            kind: "open",
            query: "needle",
            filters: { since: null, until: null, tiers: null },
            sessionId: idB,
            rank: 2,
            uuid: U(2),
          },
        ],
      );
    },
    undefined,
    log,
  );
});

test("serve: 목록과 세션 구조 열람을 검색 기록에 한 줄씩 남기고 source=llm은 구분한다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const b = sessionFile("b.jsonl", convLine(U(2), null, "needle two"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = { record: (e) => void events.push({ ...e }) };
  await withSearchServer(
    [a, b],
    async (base) => {
      const list = (await (await fetch(`${base}/api/sessions`)).json()) as {
        id: string;
      }[];
      const id = list[0]!.id;
      assert.equal(
        (await fetch(`${base}/api/session/${id}/index`)).status,
        200,
      );
      assert.equal(
        (await fetch(`${base}/api/sessions?source=llm`)).status,
        200,
      );
      assert.equal(
        (await fetch(`${base}/api/session/${id}/index?source=llm`)).status,
        200,
      );
      assert.equal((await fetch(`${base}/api/sessions?source=x`)).status, 400);
      assert.equal((await fetch(`${base}/api/session/nope/index`)).status, 404);
      // 서버 준비 확인용 검색 줄은 뺀다
      const seen = events.filter((e) => e.kind === "list" || e.kind === "view");
      assert.deepEqual(seen, [
        { kind: "list", sessionCount: 2 },
        { kind: "view", sessionId: id },
        { kind: "list", sessionCount: 2, source: "llm" },
        { kind: "view", sessionId: id, source: "llm" },
      ]);
    },
    undefined,
    log,
  );
});

test("serve: 화면 클릭을 ui 한 줄로 남기고 source=llm은 구분하며 잘못된 값·HEAD는 기록하지 않는다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = { record: (e) => void events.push({ ...e }) };
  await withSearchServer(
    [a],
    async (base) => {
      const ui = (query: string, init?: RequestInit) =>
        fetch(`${base}/api/ui-event?${query}`, init);
      assert.equal(
        (await ui("type=click&target=search-heading&reacted=0")).status,
        200,
      );
      assert.equal(
        (
          await ui(
            "type=click&target=session-item&reacted=1&rowIndex=3&filtered=1&msSinceList=900&source=llm",
          )
        ).status,
        200,
      );
      // 잘못된 열거·넘친 숫자·빠진 값·모르는 source는 400이고 기록하지 않는다
      assert.equal((await ui("type=click&target=x&reacted=0")).status, 400);
      assert.equal(
        (
          await ui(
            "type=click&target=session-item&reacted=0&rowIndex=999999&filtered=0&msSinceList=1",
          )
        ).status,
        400,
      );
      assert.equal(
        (await ui("type=click&target=session-item&reacted=0")).status,
        400,
      );
      assert.equal(
        (await ui("type=click&target=other&reacted=0&source=x")).status,
        400,
      );
      // GET이 아니면 405이고 HEAD도 기록하지 않는다
      assert.equal(
        (await ui("type=click&target=other&reacted=0", { method: "HEAD" }))
          .status,
        405,
      );
      assert.equal(
        (await ui("type=click&target=other&reacted=0", { method: "POST" }))
          .status,
        405,
      );
      assert.deepEqual(
        events.filter((e) => e.kind === "ui"),
        [
          {
            kind: "ui",
            type: "click",
            target: "search-heading",
            reacted: false,
          },
          {
            kind: "ui",
            type: "click",
            target: "session-item",
            reacted: true,
            rowIndex: 3,
            filtered: true,
            msSinceList: 900,
            source: "llm",
          },
        ],
      );
    },
    undefined,
    log,
  );
});

test("serve: 목록 떠남을 ui leave 한 줄로 남기고 모자라거나 남는 값·뒤집힌 순서는 기록하지 않는다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = { record: (e) => void events.push({ ...e }) };
  await withSearchServer(
    [a],
    async (base) => {
      const ui = (query: string, init?: RequestInit) =>
        fetch(`${base}/api/ui-event?${query}`, init);
      const leave = "type=leave&initialMaxRow=8&maxRow=40&filtered=0";
      assert.equal((await ui(`${leave}&msOnList=9000`)).status, 200);
      assert.equal((await ui(`${leave}&msOnList=9000&end=nope`)).status, 400);
      assert.equal(
        (
          await ui(
            "type=leave&initialMaxRow=8&maxRow=8&filtered=1&msOnList=10&source=llm",
          )
        ).status,
        200,
      );
      // 모자란 값, 클릭 전용 값, 얕아진 순서, 넘친 숫자, 모르는 type은 400이다
      assert.equal((await ui(leave)).status, 400);
      assert.equal(
        (await ui(`${leave}&msOnList=1&target=other&reacted=0`)).status,
        400,
      );
      assert.equal((await ui(`${leave}&msOnList=1&rowIndex=3`)).status, 400);
      assert.equal(
        (await ui("type=leave&initialMaxRow=8&maxRow=7&filtered=0&msOnList=1"))
          .status,
        400,
      );
      assert.equal(
        (
          await ui(
            "type=leave&initialMaxRow=0&maxRow=999999&filtered=0&msOnList=1",
          )
        ).status,
        400,
      );
      assert.equal(
        (await ui("type=scroll&target=other&reacted=0")).status,
        400,
      );
      assert.equal(
        (await ui(`${leave}&msOnList=1`, { method: "HEAD" })).status,
        405,
      );
      assert.deepEqual(
        events.filter((e) => e.kind === "ui"),
        [
          {
            kind: "ui",
            type: "leave",
            initialMaxRow: 8,
            maxRow: 40,
            filtered: false,
            msOnList: 9000,
          },
          {
            kind: "ui",
            type: "leave",
            initialMaxRow: 8,
            maxRow: 8,
            filtered: true,
            msOnList: 10,
            source: "llm",
          },
        ],
      );
    },
    undefined,
    log,
  );
});

test("serve: 검색 결과 떠남을 ui search-leave 한 줄로 검색 줄의 searchId와 이어 남기고 잘못된 값은 기록하지 않는다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = { record: (e) => void events.push({ ...e }) };
  await withSearchServer(
    [a],
    async (base) => {
      const all = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      events.length = 0;
      const ui = (query: string, init?: RequestInit) =>
        fetch(`${base}/api/ui-event?${query}`, init);
      const body = `type=search-leave&searchId=${all.searchId}&initialMaxGroup=0&maxGroup=0&groups=1&msShown=7000`;
      assert.equal((await ui(`${body}&end=requery`)).status, 200);
      assert.equal((await ui(`${body}&end=hide&source=llm`)).status, 200);
      // 모자란 값, 잘못된 searchId·end, 클릭·목록 전용 값, 뒤집힌 순서는 400이다
      assert.equal((await ui(body)).status, 400);
      assert.equal((await ui(`${body}&end=nope`)).status, 400);
      assert.equal(
        (await ui(`${body.replace(all.searchId, "XYZ")}&end=open`)).status,
        400,
      );
      assert.equal((await ui(`${body}&end=open&target=other`)).status, 400);
      assert.equal((await ui(`${body}&end=open&maxRow=1`)).status, 400);
      assert.equal(
        (
          await ui(
            `type=search-leave&searchId=${all.searchId}&initialMaxGroup=2&maxGroup=1&groups=3&msShown=1&end=open`,
          )
        ).status,
        400,
      );
      assert.equal(
        (await ui(`${body}&end=open`, { method: "HEAD" })).status,
        405,
      );
      assert.deepEqual(
        events.filter((e) => e.kind === "ui"),
        [
          {
            kind: "ui",
            type: "search-leave",
            searchId: all.searchId,
            initialMaxGroup: 0,
            maxGroup: 0,
            groups: 1,
            msShown: 7000,
            end: "requery",
          },
          {
            kind: "ui",
            type: "search-leave",
            searchId: all.searchId,
            initialMaxGroup: 0,
            maxGroup: 0,
            groups: 1,
            msShown: 7000,
            end: "hide",
            source: "llm",
          },
        ],
      );
    },
    undefined,
    log,
  );
});

test("serve: 이게 답과 못 찾았다를 검색에 이어 기록하고 순위·위치·표시 목록은 서버가 채운다", async () => {
  const a = sessionFile(
    "a.jsonl",
    convLine(U(1), null, "needle one") + convLine(U(3), U(1), "needle three"),
  );
  const b = sessionFile("b.jsonl", convLine(U(2), null, "needle two"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = { record: (e) => void events.push({ ...e }) };
  await withSearchServer(
    [a, b],
    async (base) => {
      events.length = 0;
      const all = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      const target = all.sessions[1]!;
      const hit = target.matches[target.matches.length - 1]!;
      const feedback = (params: string) =>
        fetch(`${base}/api/search/feedback?searchId=${all.searchId}&${params}`);

      const answered = await feedback(
        `kind=answer&sessionId=${target.sessionId}&uuid=${hit.uuid}`,
      );
      assert.equal(answered.status, 200);
      const missed = await feedback("kind=notfound");
      assert.equal(missed.status, 200);

      const filters = { since: null, until: null, tiers: null };
      assert.deepEqual(events.slice(1), [
        {
          kind: "answer",
          searchId: all.searchId,
          query: "needle",
          filters,
          sessionId: target.sessionId,
          rank: 2,
          snippetIndex: target.matches.length,
          uuid: hit.uuid,
          shown: target.matches.map((m) => m.uuid),
        },
        {
          kind: "notfound",
          searchId: all.searchId,
          query: "needle",
          filters,
          matchCount: 3,
        },
      ]);
    },
    undefined,
    log,
  );
});

test("serve: 발급하지 않은 검색, 그 결과에 없는 매치, 잘못된 kind는 기록하지 않는다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const b = sessionFile("b.jsonl", convLine(U(2), null, "needle two"));
  const events: unknown[] = [];
  const log: SearchLog = { record: (e) => void events.push(e) };
  await withSearchServer(
    [a, b],
    async (base) => {
      const all = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      events.length = 0;
      const first = all.sessions[0]!;
      const id = all.searchId;
      const statusOf = async (params: string) =>
        (await fetch(`${base}/api/search/feedback?${params}`)).status;

      assert.equal(
        await statusOf("searchId=0123456789abcdef&kind=notfound"),
        404,
      );
      assert.equal(await statusOf("searchId=not-an-id&kind=notfound"), 404);
      assert.equal(await statusOf(`searchId=${id}&kind=like`), 400);
      assert.equal(await statusOf(`searchId=${id}&kind=answer`), 404);
      assert.equal(
        await statusOf(
          `searchId=${id}&kind=answer&sessionId=${first.sessionId}&uuid=${U(9)}`,
        ),
        404,
      );
      assert.equal(
        await statusOf(
          `searchId=${id}&kind=answer&sessionId=nope&uuid=${first.matches[0]!.uuid}`,
        ),
        404,
      );
      // HEAD는 기록하지 않는다
      const head = await fetch(
        `${base}/api/search/feedback?searchId=${id}&kind=notfound`,
        { method: "HEAD" },
      );
      assert.equal(head.status, 405);
      assert.deepEqual(events, []);
    },
    undefined,
    log,
  );
});

test("serve: reason은 목록에 있는 이유만 그 검색에 이어 남긴다", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "needle"));
  const events: unknown[] = [];
  const log: SearchLog = { record: (e) => void events.push(e) };
  await withSearchServer(
    [file],
    async (base) => {
      const all = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      events.length = 0;
      const id = all.searchId;
      const statusOf = async (params: string) =>
        (await fetch(`${base}/api/search/feedback?${params}`)).status;

      assert.equal(await statusOf(`searchId=${id}&kind=reason`), 400);
      assert.equal(
        await statusOf(`searchId=${id}&kind=reason&reason=nope`),
        400,
      );
      assert.equal(
        await statusOf(
          "searchId=0123456789abcdef&kind=reason&reason=wrong-term",
        ),
        404,
      );
      assert.deepEqual(events, []);

      assert.equal(
        await statusOf(`searchId=${id}&kind=reason&reason=wrong-term`),
        200,
      );
      assert.deepEqual(events, [
        {
          kind: "notfound-reason",
          searchId: id,
          query: "needle",
          filters: { since: null, until: null, tiers: null },
          reason: "wrong-term",
        },
      ]);
    },
    undefined,
    log,
  );
});

test("serve: source=llm은 검색·열기·표시 기록에 실리고 다른 값은 400이다", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "needle"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = {
    record: (e) => void events.push(e),
  };
  await withSearchServer(
    [file],
    async (base) => {
      // 도우미의 색인 대기 검색이 남긴 줄을 비운다
      events.length = 0;
      const status = async (path: string) => (await fetch(base + path)).status;
      assert.equal(await status("/api/search?q=needle&source=human"), 400);
      assert.equal(await status("/api/search?q=needle&source="), 400);
      assert.equal(events.length, 0);

      const human = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      assert.equal("source" in events[0]!, false);

      events.length = 0;
      const llm = (await (
        await fetch(`${base}/api/search?q=needle&source=llm`)
      ).json()) as SearchResponse;
      const id = llm.sessions[0]!.sessionId;
      const uuid = llm.sessions[0]!.matches[0]!.uuid;
      await fetch(`${base}/api/session/${id}/search?q=needle&source=llm`);
      assert.equal(
        await status(
          `/api/session/${id}/attribution?uuid=${uuid}&q=needle&rank=1&searchId=${llm.searchId}&source=llm`,
        ),
        200,
      );
      assert.equal(
        await status(
          `/api/search/feedback?searchId=${llm.searchId}&kind=notfound`,
        ),
        200,
      );
      assert.deepEqual(
        events.map((e) => [e.kind, e.source]),
        [
          ["search", "llm"],
          ["search", "llm"],
          ["open", "llm"],
          ["notfound", "llm"],
        ],
      );

      events.length = 0;
      await fetch(
        `${base}/api/search/feedback?searchId=${human.searchId}&kind=notfound`,
      );
      assert.equal("source" in events[0]!, false);
    },
    undefined,
    log,
  );
});

test("serve: 검색 기록이 꺼져 있으면 기록 요청은 503이다", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "needle"));
  await withSearchServer([file], async (base) => {
    const all = (await (
      await fetch(`${base}/api/search?q=needle`)
    ).json()) as SearchResponse;
    const res = await fetch(
      `${base}/api/search/feedback?searchId=${all.searchId}&kind=notfound`,
    );
    assert.equal(res.status, 503);
  });
});

test("serve: 서버가 기억하는 검색은 최근 ISSUED_SEARCH_LIMIT개다", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "needle"));
  const log: SearchLog = { record: () => {} };
  await withSearchServer(
    [file],
    async (base) => {
      const search = async () =>
        (
          (await (
            await fetch(`${base}/api/search?q=needle`)
          ).json()) as SearchResponse
        ).searchId;
      const statusOf = async (id: string) =>
        (
          await fetch(
            `${base}/api/search/feedback?searchId=${id}&kind=notfound`,
          )
        ).status;
      const oldest = await search();
      let newest = oldest;
      for (let i = 1; i < ISSUED_SEARCH_LIMIT; i++) newest = await search();
      assert.equal(await statusOf(oldest), 200);
      // 한 개가 더 나가면 가장 오래된 검색이 밀려난다
      newest = await search();
      assert.equal(await statusOf(oldest), 404);
      assert.equal(await statusOf(newest), 200);
    },
    undefined,
    log,
  );
});

test("serve: 귀속 요청의 searchId는 발급한 형식일 때만 open에 남는다", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "needle"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = { record: (e) => void events.push({ ...e }) };
  await withSearchServer(
    [file],
    async (base) => {
      const id = sessionIdOf(file);
      const all = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      events.length = 0;
      const open = (extra: string) =>
        fetch(
          `${base}/api/session/${id}/attribution?uuid=${U(1)}&q=needle&rank=1${extra}`,
        );
      await open(`&searchId=${all.searchId}`);
      await open("&searchId=임의의 문자열");
      assert.deepEqual(
        events.map((e) => [e.kind, e.searchId]),
        [
          ["open", all.searchId],
          ["open", undefined],
        ],
      );
    },
    undefined,
    log,
  );
});

test("serve: 검색 조건은 두 검색 경로에 같이 걸리고 검색 기록에 남는다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const b = sessionFile("b.jsonl", convLine(U(2), null, "needle two"));
  const events: Record<string, unknown>[] = [];
  const log: SearchLog = {
    record: (e) => void events.push({ ...e }),
  };
  await withSearchServer(
    [a, b],
    async (base) => {
      const idA = sessionIdOf(a);
      const count = async (path: string, params: string) => {
        const res = await fetch(`${base}${path}?q=needle${params}`);
        const body = (await res.json()) as {
          matchCount?: number;
          sessions?: { matchCount: number }[];
          error?: string;
        };
        return {
          status: res.status,
          n:
            body.matchCount ??
            body.sessions?.reduce((m, s) => m + s.matchCount, 0),
          error: body.error,
        };
      };
      for (const path of ["/api/search", `/api/session/${idA}/search`]) {
        const total = path === "/api/search" ? 2 : 1;
        // 픽스처의 시각은 2026-01-01T00:00:00.000Z, 등급은 대화
        assert.equal((await count(path, "")).n, total);
        assert.equal((await count(path, "&tiers=conversation")).n, total);
        assert.equal((await count(path, "&tiers=tool,meta")).n, 0);
        assert.equal(
          (await count(path, "&since=2026-01-01T00:00:00.000Z")).n,
          total,
        );
        assert.equal(
          (await count(path, "&since=2026-01-01T00:00:00.001Z")).n,
          0,
        );
        assert.equal(
          (await count(path, "&until=2026-01-01T00:00:00.000Z")).n,
          0,
        );
        assert.equal(
          (await count(path, "&until=2026-01-01T00:00:00.001Z")).n,
          total,
        );
        assert.deepEqual(await count(path, "&since=nope"), {
          status: 400,
          n: undefined,
          error: "시작 시각 형식이 올바르지 않습니다",
        });
        assert.equal(
          (await count(path, "&until=nope")).error,
          "끝 시각 형식이 올바르지 않습니다",
        );
        assert.equal(
          (
            await count(
              path,
              "&since=2026-02-01T00:00:00Z&until=2026-01-01T00:00:00Z",
            )
          ).error,
          "기간이 비어 있습니다",
        );
        assert.equal(
          (await count(path, "&tiers=")).error,
          "종류가 올바르지 않습니다",
        );
        assert.equal(
          (await count(path, "&tiers=foo")).error,
          "종류가 올바르지 않습니다",
        );
      }

      events.length = 0;
      await fetch(
        `${base}/api/search?q=needle&since=2025-12-31T15:00:00%2B09:00&tiers=tool,conversation,tool`,
      );
      const idB = sessionIdOf(b);
      const q = "q=needle&rank=1&since=2025-12-31T15:00:00Z&tiers=conversation";
      await fetch(`${base}/api/session/${idB}/attribution?uuid=${U(2)}&${q}`);
      // 조건이 올바르지 않으면 응답은 그대로 하고 open만 남기지 않는다
      const bad = await fetch(
        `${base}/api/session/${idB}/attribution?uuid=${U(2)}&q=needle&rank=1&tiers=foo`,
      );
      assert.equal(bad.status, 200);
      assert.deepEqual(
        events.map((e) => [e.kind, e.filters]),
        [
          [
            "search",
            {
              since: "2025-12-31T06:00:00.000Z",
              until: null,
              tiers: ["conversation", "tool"],
            },
          ],
          [
            "open",
            {
              since: "2025-12-31T15:00:00.000Z",
              until: null,
              tiers: ["conversation"],
            },
          ],
        ],
      );
    },
    undefined,
    log,
  );
});

test("FileSearchLog: 소유자만 읽는 JSONL에 한 줄씩 덧붙인다", () => {
  const dir = path.join(
    mkdtempSync(path.join(tmpdir(), "sessgraph-log-")),
    "c",
  );
  const log = new FileSearchLog(dir);
  log.record({
    kind: "open",
    query: "q",
    filters: { since: null, until: null, tiers: null },
    sessionId: "s",
    rank: 1,
    uuid: "u",
  });
  log.record({
    kind: "open",
    query: "q2",
    filters: { since: null, until: null, tiers: null },
    sessionId: "s",
    rank: 3,
    uuid: "u",
  });
  const lines = readFileSync(log.filePath, "utf8").trimEnd().split("\n");
  const parsed = lines.map((l) => JSON.parse(l) as SearchLogEvent);
  assert.deepEqual(
    parsed.map((e) => (e.kind === "open" ? e.query : null)),
    ["q", "q2"],
  );
  assert.match(parsed[0]!.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(statSync(log.filePath).mode & 0o777, 0o600);
});

test("FileSearchLog: 쓰지 못하면 알리기만 하고 던지지 않는다", () => {
  const blocker = sessionFile("blocker", "");
  const errors: string[] = [];
  const log = new FileSearchLog(path.join(blocker, "c"), (m) => errors.push(m));
  log.record({
    kind: "open",
    query: "q",
    filters: { since: null, until: null, tiers: null },
    sessionId: "s",
    rank: 1,
    uuid: "u",
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /^검색 기록을 남기지 못했습니다: /);
});

test("serve: 검색 색인이 없으면 검색만 503이고 다른 API는 정상이다", async () => {
  const file = sessionFile("s.jsonl", convLine(U(1), null, "x"));
  const blocker = sessionFile("blocker", "");
  await withSearchServer(
    [file],
    async (base) => {
      const res = await fetch(`${base}/api/search?q=needle`);
      assert.equal(res.status, 503);
      assert.match(
        ((await res.json()) as { error: string }).error,
        /^검색 색인을 만들 수 없습니다: /,
      );
      assert.equal((await fetch(`${base}/api/sessions`)).status, 200);
    },
    path.join(blocker, "cache"),
  );
});

test("isStale: size·mtime이 같아도 inode가 다르면 stale이다", () => {
  // size/mtimeMs 축을 일부러 동일하게 둬 ino 비교가 실제로 결과를
  // 좌우하는지 검증한다 (2026-09-03 리뷰). 실제 파일에서 이 세 축을
  // 독립적으로 재현하려 하면 파일시스템의 타임스탬프 정밀도 한계(예:
  // `utimesSync`가 밀리초 미만을 못 담는 것)에 부딪히므로, 순수 함수를
  // 직접 값 비교로 검증한다.
  const baseline = { ino: 1, size: 100, mtimeMs: 1_000 };
  const current = { ino: 2, size: 100, mtimeMs: 1_000 };
  assert.equal(isStale(current, baseline), true);
});

test("isStale: 세 값이 모두 같으면 stale이 아니다", () => {
  const baseline = { ino: 1, size: 100, mtimeMs: 1_000 };
  const current = { ino: 1, size: 100, mtimeMs: 1_000 };
  assert.equal(isStale(current, baseline), false);
});

test("serve: 재인덱싱이 ADR-0004 불변식 위반으로 실패하면 낡은 인덱스로 폴백하지 않고 500", async () => {
  await withServer("compact-split", async (base, file, id) => {
    await fetch(`${base}/api/session/${id}/index`); // 최초 인덱싱으로 state를 만든다
    // parentUuid 필드를 통째로 제거한 내용으로 갈아엎는다 — buildIndexDetailed가
    // throw하는 불변식 위반(ADR-0004)을 요청 처리 도중 재현한다.
    writeFileSync(
      file,
      readFileSync(
        path.join(fixturesDir, "no-parent-field.anon.jsonl"),
        "utf8",
      ),
    );
    const res = await fetch(`${base}/api/session/${id}/index`);
    assert.equal(res.status, 500);
    const payload = (await res.json()) as { error: string };
    assert.match(payload.error, /parentUuid 필드가 전혀 없습니다/);
  });
});

test("serve: 세션 인덱싱 실패는 그 세션에만 국한된다", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-serve-"));
  const goodFile = path.join(dir, "good.jsonl");
  const badFile = path.join(dir, "bad.jsonl");
  copyFileSync(path.join(fixturesDir, "compact-split.anon.jsonl"), goodFile);
  copyFileSync(path.join(fixturesDir, "no-parent-field.anon.jsonl"), badFile);
  const registry = registerSessions([goodFile, badFile]);
  const goodId = sessionIdOf(goodFile);
  const badId = sessionIdOf(badFile);
  const server = createServer(createRequestHandler(registry));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  try {
    const badRes = await fetch(`${base}/api/session/${badId}/index`);
    assert.equal(badRes.status, 500);

    const goodRes = await fetch(`${base}/api/session/${goodId}/index`);
    assert.equal(goodRes.status, 200, "다른 세션은 영향받지 않아야 함");

    const sessions = (await (
      await fetch(`${base}/api/sessions`)
    ).json()) as SessionSummary[];
    const badSummary = sessions.find((s) => s.id === badId);
    assert.equal(badSummary?.status, "failed");
    assert.match(badSummary?.failure ?? "", /parentUuid 필드가 전혀 없습니다/);
    assert.equal(badSummary?.firstTimestamp, null, "실패 세션은 시각이 null");
    assert.equal(badSummary?.filteredNodeCount, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("serve: 쓰기 메서드는 어떤 경로에서도 405 (ADR-0003)", async () => {
  await withServer("compact-split", async (base, _file, id) => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await fetch(`${base}/api/session/${id}/index`, { method });
      assert.equal(res.status, 405, `${method}가 405가 아님`);
    }
  });
});

test("serve: /는 뷰어 HTML을 응답한다", async () => {
  await withServer("compact-split", async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await res.text(), /sessgraph/);
  });
});

test("serve: 정적 루트 밖으로 나가는 경로는 404", async () => {
  await withServer("compact-split", async (base) => {
    const res = await fetch(`${base}/..%2f..%2fpackage.json`);
    assert.equal(res.status, 404);
  });
});

test("serve: 정적 루트에 테스트 산출물이 섞여 노출되지 않는다", async () => {
  // src/web/CLAUDE.md "이 스코프가 하지 않는 것" — serveStatic은 파일명
  // allowlist 없이 정적 루트 안의 파일을 그대로 응답하므로, 빌드 산출물
  // 배치가 곧 노출 범위다. 2026-09-03 리뷰에서 dist/web/에 format.test.js가
  // 섞여 나온 회귀가 실제로 있었다 (scripts/copy-web-assets.js).
  await withServer("compact-split", async (base) => {
    const res = await fetch(`${base}/format.test.js`);
    assert.equal(res.status, 404);
  });
});

test("serve: 빈 파일도 정상 기동하고 세그먼트 0개를 응답한다", async () => {
  await withServer("empty", async (base, _file, id) => {
    const res = await fetch(`${base}/api/session/${id}/index`);
    assert.equal(res.status, 200);
    const index = (await res.json()) as IndexResult;
    assert.equal(index.nodeCount, 0);
    assert.deepEqual(index.segments, []);
  });
});

test("runServe: 준 경로가 전부 없으면 서버를 띄우지 않고 종료 코드 2", async () => {
  const errors: string[] = [];
  const code = await runServe(
    [path.join(tmpdir(), "sessgraph-does-not-exist.jsonl")],
    () => {},
    (line) => errors.push(line),
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /파일을 찾을 수 없습니다/);
});

test("runServe: --allowed-host가 비었거나 포트가 범위 밖이면 서버를 띄우지 않고 종료 코드 2", async () => {
  const session = path.join(fixturesDir, "compact-split.anon.jsonl");
  for (const [value, message] of [
    [",", /값이 비었습니다/],
    ["a.example:99999", /범위\(1~65535\)/],
    ["*", /올바르지 않습니다/],
  ] as const) {
    const errors: string[] = [];
    const code = await runServe(
      [session, "--port", "0", "--allowed-host", value],
      () => {},
      (line) => errors.push(line),
    );
    assert.equal(code, 2, value);
    assert.match(errors.join("\n"), message);
  }
});

test("runServe: 파일 경로가 없으면 종료 코드 2", async () => {
  const errors: string[] = [];
  const code = await runServe(
    [],
    () => {},
    (line) => errors.push(line),
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /세션 파일 경로가 필요합니다/);
});

test("runServe: 준 경로 중 일부만 있으면 기동하고, 없는 쪽은 세션 목록에 실패로 남는다", async () => {
  const missing = path.join(tmpdir(), "sessgraph-does-not-exist.jsonl");
  const errors: string[] = [];
  const logs: string[] = [];
  const promise = runServe(
    [
      path.join(fixturesDir, "compact-split.anon.jsonl"),
      missing,
      "--port",
      "0",
    ],
    (line) => logs.push(line),
    (line) => errors.push(line),
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const urlLine = logs.find((l) => l.startsWith("http://"));
  assert.ok(urlLine, "서버가 기동되어야 함");
  const base = urlLine.trim();

  const sessions = (await (await fetch(`${base}/api/sessions`)).json()) as {
    failure: string | null;
  }[];
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s) => s.failure !== null).length, 1);

  process.emit("SIGINT");
  await promise;
});

test("runServe: 인덱싱 불변식 위반이어도 그 세션이 등록의 전부가 아니면 기동한다 (ADR-0004는 세션 단위로 적용)", async () => {
  const logs: string[] = [];
  const promise = runServe(
    [
      path.join(fixturesDir, "compact-split.anon.jsonl"),
      path.join(fixturesDir, "no-parent-field.anon.jsonl"),
      "--port",
      "0",
    ],
    (line) => logs.push(line),
    () => {},
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const urlLine = logs.find((l) => l.startsWith("http://"));
  assert.ok(urlLine, "서버가 기동되어야 함 — 실패 확정은 세션을 열 때다");
  process.emit("SIGINT");
  await promise;
});

test("runServe: 포트가 사용 중이면 다른 포트를 고르지 않고 종료 코드 2", async () => {
  const blocker = createServer(() => {});
  await new Promise<void>((resolve) =>
    blocker.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = blocker.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const errors: string[] = [];
  try {
    const code = await runServe(
      [
        path.join(fixturesDir, "compact-split.anon.jsonl"),
        "--port",
        String(port),
      ],
      () => {},
      (line) => errors.push(line),
    );
    assert.equal(code, 2);
    assert.match(errors.join("\n"), new RegExp(`포트 ${port}이 사용 중입니다`));
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

async function withTmpSession(
  content: string,
  body: (list: () => Promise<SessionSummary[]>, file: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-meta-"));
  const file = path.join(dir, "session.jsonl");
  writeFileSync(file, content);
  const server: Server = createServer(
    createRequestHandler(registerSessions([file])),
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const list = async () =>
    (await (
      await fetch(`http://127.0.0.1:${port}/api/sessions`)
    ).json()) as SessionSummary[];
  try {
    await body(list, file);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const userLine = (text: string, ts = "2026-01-01T00:00:01.000Z") =>
  JSON.stringify({ type: "user", timestamp: ts, message: { content: text } });

test("serve: /api/sessions는 제목·출처·lastModifiedAt을 돌려준다", async () => {
  await withTmpSession(`${userLine("시작 질문")}\n`, async (list) => {
    const [s] = await list();
    assert.equal(s!.title, "시작 질문");
    assert.equal(s!.titleSource, "first-user-message");
    assert.match(s!.lastModifiedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
  });
});

test("serve: 파일 끝에 제목이 추가되면 지문이 바뀌어 제목이 갱신된다", async () => {
  await withTmpSession(`${userLine("질문")}\n`, async (list, file) => {
    assert.equal((await list())[0]!.titleSource, "first-user-message");
    appendFileSync(
      file,
      `${JSON.stringify({ type: "ai-title", aiTitle: "새 제목" })}\n`,
    );
    const [s] = await list();
    assert.equal(s!.title, "새 제목");
    assert.equal(s!.titleSource, "ai-title");
  });
});

test("serve: 기동 뒤 파일이 사라지면 failed, 돌아오면 복구된다", async () => {
  await withTmpSession(`${userLine("질문")}\n`, async (list, file) => {
    const moved = `${file}.moved`;
    renameSync(file, moved);
    const [gone] = await list();
    assert.equal(gone!.status, "failed");
    assert.match(gone!.failure ?? "", /파일을 찾을 수 없습니다/);
    assert.equal(gone!.title, null);
    assert.equal(gone!.titleSource, null);
    assert.equal(gone!.lastModifiedAt, null);
    assert.equal(gone!.firstTimestamp, null);

    renameSync(moved, file);
    const [back] = await list();
    assert.equal(back!.status, "unread");
    assert.equal(back!.title, "질문");
  });
});

test("serve: 기동 시 없던 파일이 나중에 생기면 복구된다", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-meta-"));
  const file = path.join(dir, "late.jsonl");
  const server: Server = createServer(
    createRequestHandler(registerSessions([file])),
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const get = async () =>
      (await (
        await fetch(`http://127.0.0.1:${port}/api/sessions`)
      ).json()) as SessionSummary[];
    assert.equal((await get())[0]!.status, "failed");
    writeFileSync(file, `${userLine("늦은 질문")}\n`);
    const [s] = await get();
    assert.equal(s!.status, "unread");
    assert.equal(s!.title, "늦은 질문");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("serve: 메타 읽기 오류는 그 세션만 failed로 승격하고 복구되면 돌아온다", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root는 chmod로 읽기를 막을 수 없다");
    return;
  }
  await withTmpSession(`${userLine("질문")}\n`, async (list, file) => {
    chmodSync(file, 0o000);
    try {
      const [bad] = await list();
      assert.equal(bad!.status, "failed");
      assert.match(bad!.failure ?? "", /EACCES|permission/i);
      assert.equal(bad!.title, null);
      assert.equal(bad!.firstTimestamp, null);
    } finally {
      chmodSync(file, 0o644);
    }
    const [ok] = await list();
    assert.equal(ok!.status, "unread");
    assert.equal(ok!.title, "질문");
  });
});

test("serve: 검색 기록의 syncedFiles는 바뀐 파일만 센다", async () => {
  const a = sessionFile("a.jsonl", convLine(U(1), null, "needle one"));
  const events: unknown[] = [];
  const log: SearchLog = { record: (e) => void events.push(e) };
  await withSearchServer(
    [a],
    async (base) => {
      await fetch(`${base}/api/search?q=needle`);
      events.length = 0;
      await fetch(`${base}/api/search?q=needle`);
      appendFileSync(a, convLine(U(2), U(1), "needle two") + "\n");
      const after = (await (
        await fetch(`${base}/api/search?q=needle`)
      ).json()) as SearchResponse;
      assert.equal(after.sessions[0]!.matchCount, 2);
      assert.deepEqual(
        events.map((e) => (e as { syncedFiles: number }).syncedFiles),
        [0, 1],
      );
    },
    undefined,
    log,
  );
});

/** 결정 버튼 경로 시험용 서버. 질문 파일을 둔 임시 캐시 디렉터리로 띄운다 */
async function withDecisionServer(
  questions: unknown,
  body: (base: string, dir: string, port: number) => Promise<void>,
  decisionDir: "dir" | "off" = "dir",
  allowedHosts: readonly string[] = [],
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-decisions-http-"));
  if (questions !== undefined) {
    writeFileSync(path.join(dir, "decisions.json"), JSON.stringify(questions));
  }
  const file = path.join(dir, "session.jsonl");
  copyFileSync(path.join(fixturesDir, "compact-split.anon.jsonl"), file);
  const server: Server = createServer(
    createRequestHandler(
      registerSessions([file]),
      null,
      null,
      decisionDir === "dir" ? dir : null,
      allowedHosts,
    ),
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await body(`http://127.0.0.1:${port}`, dir, port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const DECISION_Q = [
  {
    id: "f1",
    title: "잠금 대기",
    body: "설명",
    options: [
      { value: "code", label: "고침", detail: "약 5줄" },
      { value: "hold", label: "둠", detail: "아무것도 안 함" },
    ],
  },
];

test("serve: /api/decisions는 질문과 지문을 주고 없으면 빈 배열, 형식이 틀리면 500이다", async () => {
  await withDecisionServer(undefined, async (base) => {
    const res = await fetch(`${base}/api/decisions`);
    assert.deepEqual(await res.json(), { decisions: [] });
  });
  await withDecisionServer(DECISION_Q, async (base) => {
    const body = (await (await fetch(`${base}/api/decisions`)).json()) as {
      decisions: { id: string; rev: string; answer: unknown }[];
    };
    assert.equal(body.decisions[0]!.id, "f1");
    assert.equal(typeof body.decisions[0]!.rev, "string");
    assert.equal(body.decisions[0]!.answer, null);
  });
  await withDecisionServer({ id: "f1" }, async (base) => {
    assert.equal((await fetch(`${base}/api/decisions`)).status, 500);
  });
});

test("serve: /api/decision은 같은 출처 클릭과 헤더 없는 도구만 기록하고 위조는 403이다", async () => {
  await withDecisionServer(DECISION_Q, async (base, dir, port) => {
    const rev = (
      (await (await fetch(`${base}/api/decisions`)).json()) as {
        decisions: { rev: string }[];
      }
    ).decisions[0]!.rev;
    const url = `${base}/api/decision?id=f1&rev=${rev}&value=code`;
    const log = path.join(dir, "decisions.jsonl");
    const lines = () =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;

    // 위조: 교차 출처, 다른 Origin, 다른 Host(DNS rebinding)는 기록하지 않는다
    for (const headers of [
      { "sec-fetch-site": "cross-site" },
      { origin: "http://evil.example" },
      { host: "evil.example:" + port },
    ]) {
      const r = await rawGet(port, url.replace(base, ""), headers);
      assert.equal(r.status, 403);
    }
    assert.equal(lines(), 0);

    // 같은 출처 클릭과 헤더 없는 curl은 기록된다
    const click = await rawGet(port, url.replace(base, ""), {
      "sec-fetch-site": "same-origin",
      origin: `http://127.0.0.1:${port}`,
    });
    assert.equal(click.status, 200);
    assert.equal((await fetch(url)).status, 200);
    assert.equal(lines(), 2);

    // 없는 질문 404, 없는 보기 400, 바뀐 질문(지문 불일치) 409, HEAD·POST 405
    assert.equal(
      (await fetch(`${base}/api/decision?id=p9&rev=${rev}&value=code`)).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/api/decision?id=f1&rev=${rev}&value=zzz`)).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/api/decision?id=f1&rev=old&value=code`)).status,
      409,
    );
    assert.equal((await fetch(url, { method: "HEAD" })).status, 405);
    assert.equal((await fetch(url, { method: "POST" })).status, 405);
    assert.equal(lines(), 2);
  });
});

test("serve: --allowed-host의 주소는 https Origin으로도 기록하고 그 밖의 주소·Origin은 거부한다", async () => {
  await withDecisionServer(
    DECISION_Q,
    async (base, dir, port) => {
      const rev = (
        (await (await fetch(`${base}/api/decisions`)).json()) as {
          decisions: { rev: string }[];
        }
      ).decisions[0]!.rev;
      const target = `/api/decision?id=f1&rev=${rev}&value=code`;
      const log = path.join(dir, "decisions.jsonl");
      const lines = () =>
        existsSync(log)
          ? readFileSync(log, "utf8").trim().split("\n").length
          : 0;
      const proxied = {
        host: "alias.example",
        "sec-fetch-site": "same-origin",
        origin: "https://alias.example",
      };
      // 거부: 허용 목록 밖의 Host, 허용 주소에 다른 Origin·교차 출처, 대소문자만 다른 Host는 통과
      for (const headers of [
        { ...proxied, host: "evil.example", origin: "https://evil.example" },
        { ...proxied, origin: "https://evil.example" },
        { ...proxied, "sec-fetch-site": "cross-site" },
        // loopback은 https Origin을 받지 않는다
        {
          host: `127.0.0.1:${port}`,
          origin: `https://127.0.0.1:${port}`,
        },
      ]) {
        assert.equal((await rawGet(port, target, headers)).status, 403);
      }
      assert.equal(lines(), 0);
      assert.equal((await rawGet(port, target, proxied)).status, 200);
      assert.equal(
        (await rawGet(port, target, { ...proxied, host: "Alias.Example" }))
          .status,
        200,
      );
      assert.equal(lines(), 2);
    },
    "dir",
    ["alias.example"],
  );
});

test("serve: --allowed-host 값의 형식을 검사한다", () => {
  assert.deepEqual(parseAllowedHosts(undefined), { ok: true, hosts: [] });
  assert.deepEqual(parseAllowedHosts(" A.example , b.example:8443 ,"), {
    ok: true,
    hosts: ["a.example", "b.example:8443"],
  });
  for (const bad of [
    "*",
    "http://a.example",
    "a.example/x",
    "a b",
    "-a",
    "",
    ",",
    " , ",
    "a.example:0",
    "a.example:99999",
  ]) {
    assert.equal(parseAllowedHosts(bad).ok, false, JSON.stringify(bad));
  }
  assert.equal(parseAllowedHosts("a.example:65535").ok, true);
});

test("serve: 결정 기록이 꺼져 있으면 /api/decision은 503, /api/decisions는 빈 배열이다", async () => {
  await withDecisionServer(
    DECISION_Q,
    async (base) => {
      assert.equal(
        (await fetch(`${base}/api/decision?id=f1&rev=x&value=code`)).status,
        503,
      );
      assert.deepEqual(await (await fetch(`${base}/api/decisions`)).json(), {
        decisions: [],
      });
    },
    "off",
  );
});

/** 헤더를 마음대로 정해 GET을 보낸다. fetch는 Host·Origin을 바꾸지 못한다 */
function rawGet(
  port: number,
  pathAndQuery: string,
  headers: Record<string, string>,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathAndQuery,
        method: "GET",
        headers: { host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("serve: 세션 하나 검색은 워커 응답 전에 인덱스를 만들고, 질의 중 덧붙은 매치도 귀속한다", async () => {
  const file = sessionFile(
    "overlap.jsonl",
    convLine(U(1), null, "first") + "\n",
  );
  const registry = registerSessions([file]);
  const entry = registry.get(sessionIdOf(file))!;
  let builtBeforeReply = false;
  const worker = {
    searchOne: () =>
      new Promise((resolve) => {
        setImmediate(() => {
          builtBeforeReply = entry.state !== null;
          appendFileSync(file, convLine(U(2), U(1), "needle") + "\n");
          resolve({
            index: {
              ready: true,
              indexedSessions: 1,
              totalSessions: 1,
              failed: [],
              suspect: [],
            },
            matchCount: 1,
            excludedMatchCount: 0,
            matches: [
              {
                tier: "conversation",
                timestamp: null,
                uuid: U(2),
                excerpt: "",
              },
            ],
          });
        });
      }),
  } as unknown as SearchIndexClient;
  const server = createServer(createRequestHandler(registry, worker));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as { port: number };
  try {
    const r = (await (
      await fetch(
        `http://127.0.0.1:${port}/api/session/${entry.id}/search?q=needle`,
      )
    ).json()) as SessionSearchResponse;
    assert.equal(builtBeforeReply, true);
    assert.equal(r.matches[0]!.attribution.kind, "segment");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
