import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { Worker } from "node:worker_threads";

import { NO_FILTERS } from "../../core/search-filters.js";
import { SearchIndexClient, SearchIndexError } from "./client.js";
import type { SearchReply } from "./protocol.js";

const dir = mkdtempSync(path.join(tmpdir(), "search-client-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const line = (text: string, ts: string) =>
  JSON.stringify({
    type: "user",
    uuid: `u-${text}`,
    timestamp: ts,
    message: { content: text },
  }) + "\n";

async function untilReady(client: SearchIndexClient): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const r = await client.searchAll("___");
    if (r.index.ready) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("색인이 준비되지 않았습니다");
}

describe("SearchIndexClient", () => {
  it("백그라운드 색인 후 전 세션·세션 하나를 검색하고, 덧붙인 내용은 다음 요청에 반영한다", async () => {
    const a = path.join(dir, "a.jsonl");
    const b = path.join(dir, "b.jsonl");
    const missing = path.join(dir, "missing.jsonl");
    writeFileSync(a, line("needle in a", "2026-01-01T00:00:00Z"));
    writeFileSync(b, line("other", "2026-01-01T00:00:00Z"));
    const client = new SearchIndexClient({
      cacheDir: path.join(dir, "cache"),
      paths: [a, b, missing],
    });
    try {
      await untilReady(client);

      const all = await client.searchAll("needle");
      assert.deepEqual(
        all.sessions.map((s) => [s.path, s.matchCount]),
        [[a, 1]],
      );
      assert.equal(all.index.indexedSessions, 3);
      assert.deepEqual(
        all.index.failed.map((f) => f.path),
        [missing],
      );

      appendFileSync(b, line("needle later", "2026-01-02T00:00:00Z"));
      const one = await client.searchOne("needle", b);
      assert.equal(one.matchCount, 1);
      assert.equal(one.matches[0]!.excerpt, "needle later");
    } finally {
      await client.close();
    }
  });

  it("쉬는 동안 바뀐 파일을 맞춰 두어 다음 검색이 동기화를 기다리지 않는다", async () => {
    const a = path.join(dir, "idle.jsonl");
    writeFileSync(a, line("first", "2026-01-01T00:00:00Z"));
    const client = new SearchIndexClient({
      cacheDir: path.join(dir, "cache-idle"),
      paths: [a],
      idleRefreshMs: 10,
    });
    try {
      await untilReady(client);
      appendFileSync(a, line("needle idle", "2026-01-02T00:00:00Z"));
      // 주기가 여러 번 돌 시간을 준다
      await new Promise((resolve) => setTimeout(resolve, 500));

      const all = await client.searchAll("needle");
      assert.equal(all.syncedFiles, 0);
      assert.deepEqual(
        all.sessions.map((s) => [s.path, s.matchCount]),
        [[a, 1]],
      );
    } finally {
      await client.close();
    }
  });

  it("쉬는 동안의 동기화가 잠금 대기 5초를 넘겨 실패해도 워커는 살아 다음 검색에 답한다", async () => {
    const a = path.join(dir, "idle-locked.jsonl");
    const cacheDir = path.join(dir, "cache-idle-locked");
    writeFileSync(a, line("first", "2026-01-01T00:00:00Z"));
    const client = new SearchIndexClient({
      cacheDir,
      paths: [a],
      idleRefreshMs: 10,
    });
    let other: DatabaseSync | null = null;
    try {
      await untilReady(client);
      // 다른 프로세스가 쓰기 잠금을 쥔 상황. 워커의 `busy_timeout`(5초)보다 오래 쥔다
      other = new DatabaseSync(path.join(cacheDir, "search-v1.sqlite"));
      other.exec("BEGIN IMMEDIATE");
      appendFileSync(a, line("needle locked", "2026-01-02T00:00:00Z"));
      await new Promise((resolve) => setTimeout(resolve, 5500));
      other.exec("ROLLBACK");

      const all = await client.searchAll("needle");
      assert.deepEqual(
        all.sessions.map((s) => [s.path, s.matchCount]),
        [[a, 1]],
      );
    } finally {
      other?.close();
      await client.close();
    }
  });

  it("쉬는 동안 갱신을 끄면 바뀐 파일은 다음 검색이 동기화한다", async () => {
    const a = path.join(dir, "idle-off.jsonl");
    writeFileSync(a, line("first", "2026-01-01T00:00:00Z"));
    const client = new SearchIndexClient({
      cacheDir: path.join(dir, "cache-idle-off"),
      paths: [a],
      idleRefreshMs: 0,
    });
    try {
      await untilReady(client);
      appendFileSync(a, line("needle idle", "2026-01-02T00:00:00Z"));
      await new Promise((resolve) => setTimeout(resolve, 100));

      const all = await client.searchAll("needle");
      assert.equal(all.syncedFiles, 1);
      assert.deepEqual(
        all.sessions.map((s) => [s.path, s.matchCount]),
        [[a, 1]],
      );
    } finally {
      await client.close();
    }
  });

  it("앞 요청 뒤에 선 검색은 기다린 시간을 그 요청의 종류로 싣고, 기다리지 않은 검색은 빈 객체를 싣는다", async () => {
    const a = path.join(dir, "queued.jsonl");
    writeFileSync(a, line("needle", "2026-01-01T00:00:00Z"));
    const client = new SearchIndexClient({
      cacheDir: path.join(dir, "cache-queued"),
      paths: [a],
      idleRefreshMs: 0,
    });
    try {
      await untilReady(client);
      // 앞 검색이 ms로 잡히도록 그 검색이 동기화할 내용을 넉넉히 덧붙인다
      const filler = (_: unknown, i: number) =>
        line(`filler ${i}`, "2026-01-02T00:00:00Z");
      appendFileSync(a, Array.from({ length: 20_000 }, filler).join(""));
      const sent = Date.now();
      const [all, one] = await Promise.all([
        client.searchAll("needle"),
        client.searchOne("needle", a),
      ]);
      const elapsed = Date.now() - sent;
      assert.deepEqual(all.queuedBehind, {});
      assert.deepEqual(Object.keys(one.queuedBehind ?? {}), ["all"]);
      const behindAll = one.queuedBehind?.all ?? 0;
      assert.ok(behindAll > 0 && behindAll <= elapsed);
    } finally {
      await client.close();
    }
  });

  it("보낸 시각이 없는 요청에도 답하고 기다린 시간은 싣지 않는다", async () => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: { cacheDir: path.join(dir, "cache-unsent"), paths: [] },
    });
    try {
      const reply = await new Promise<SearchReply>((resolve, reject) => {
        worker.once("message", resolve).once("error", reject);
        worker.postMessage({
          id: 1,
          kind: "all",
          query: "x",
          filters: NO_FILTERS,
        });
      });
      assert.ok("result" in reply && reply.result.kind === "all");
      assert.equal(reply.result.queuedBehind, undefined);
    } finally {
      await worker.terminate();
    }
  });

  it("캐시 디렉터리를 만들 수 없으면 검색이 unavailable로 실패한다", async () => {
    const blocker = path.join(dir, "blocker");
    writeFileSync(blocker, "");
    const client = new SearchIndexClient({
      cacheDir: path.join(blocker, "cache"),
      paths: [],
    });
    try {
      await assert.rejects(
        client.searchAll("x"),
        (err: unknown) =>
          err instanceof SearchIndexError && err.code === "unavailable",
      );
    } finally {
      await client.close();
    }
  });
});

describe("쉬는 동안 갱신의 실패 줄", () => {
  it("스펙이 적은 문구와 워커 코드의 문구가 같다", () => {
    // 스펙의 읽는 규칙은 이 문구로 서버 표준 에러의 실패 줄을 센다. 한쪽만
    // 바뀌면 센 값이 조용히 0이 된다
    const phrase =
      "[sessgraph] 쉬는 동안 색인 갱신이 실패해 이 바퀴를 접습니다:";
    const worker = readFileSync(
      new URL("./worker.js", import.meta.url),
      "utf8",
    );
    const spec = readFileSync(
      new URL(
        "../../../docs/spec/20261015-1821-search-index.spec.md",
        import.meta.url,
      ),
      "utf8",
    );
    assert.ok(worker.includes(phrase), "worker.ts의 실패 줄 문구가 다르다");
    assert.ok(spec.includes(phrase), "스펙의 실패 줄 문구가 다르다");
  });
});
