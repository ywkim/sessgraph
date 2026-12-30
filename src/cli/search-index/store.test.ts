import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it, mock } from "node:test";

import type { SearchFilters } from "../../core/types.js";
import {
  directOneWhere,
  excerptOf,
  SearchStore,
  SESSIONS_LIMIT,
} from "./store.js";

const dir = mkdtempSync(path.join(tmpdir(), "search-store-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function cacheDir(): string {
  return path.join(dir, `cache${n++}`);
}
function session(lines: unknown[], tail = ""): string {
  const file = path.join(dir, `s${n++}.jsonl`);
  writeFileSync(
    file,
    lines.map((l) => JSON.stringify(l) + "\n").join("") + tail,
  );
  return file;
}
const user = (text: string, ts: string | null, uuid = `u-${text}`) => ({
  type: "user",
  uuid,
  timestamp: ts,
  message: { content: text },
});
const toolUse = (cmd: string, ts: string) => ({
  type: "assistant",
  uuid: `t-${cmd}`,
  timestamp: ts,
  message: {
    content: [{ type: "tool_use", id: "x", input: { command: cmd } }],
  },
});

describe("SearchStore", () => {
  it("캐시 디렉터리는 0700, 색인 파일과 WAL은 0600으로 만든다", () => {
    const cache = cacheDir();
    const store = SearchStore.open(cache);
    store.sync(session([user("hello", "2026-01-01T00:00:00Z")]));
    const file = path.join(cache, "search-v1.sqlite");
    assert.equal(statSync(cache).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(`${file}-wal`).mode & 0o777, 0o600);
    store.close();
  });

  it("큰따옴표로 감싼 검색어는 대소문자를 무시하고 구(phrase)로 찾는다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("Secret Manager 설정", "2026-01-01T00:00:00Z"),
      user("manager secret", "2026-01-01T00:00:01Z"),
    ]);
    store.sync(f);
    const r = store.searchOne('"secret manager"', f);
    assert.equal(r.matchCount, 1);
    assert.equal(r.matches[0]!.uuid, "u-Secret Manager 설정");
    store.close();
  });

  it("띄어 쓴 낱말은 순서와 거리에 상관없이 모두 든 행을 찾는다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("영상통화 대기열을 비웠다", "2026-01-01T00:00:00Z"),
      user("대기열만 있다", "2026-01-01T00:00:01Z"),
      user("컨텍스트 압축 시점까지 남긴다", "2026-01-01T00:00:02Z"),
      user("인증서 갱신은 결제 뒤에 x", "2026-01-01T00:00:03Z"),
    ]);
    store.sync(f);
    // 3글자끼리, 2글자끼리, 섞어서, 1글자까지
    assert.equal(store.searchOne("대기열 영상통화", f).matchCount, 1);
    assert.equal(store.searchOne("압축 까지", f).matchCount, 1);
    assert.equal(store.searchOne("인증서 갱신 결제", f).matchCount, 1);
    assert.equal(store.searchOne("결제 x 인증서", f).matchCount, 1);
    assert.equal(store.searchOne("대기열  ", f).matchCount, 2);
    assert.equal(store.searchOne("대기열 없음", f).matchCount, 0);
    const all = store.searchAll("압축 까지", new Set([f]));
    assert.equal(all.sessions[0]!.matchCount, 1);
    store.close();
  });

  it("3글자 이상 낱말과 2글자 낱말을 섞어도 2글자의 비ASCII 대소문자를 무시한다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("Éa Manager 설정", "2026-01-01T00:00:00Z"),
      user("Manager 설정만", "2026-01-01T00:00:01Z"),
    ]);
    store.sync(f);
    assert.equal(store.searchOne("manager éa", f).matchCount, 1);
    assert.equal(store.searchOne("manager 없다", f).matchCount, 0);
    const all = store.searchAll("설정 éa manager", new Set([f]));
    assert.equal(all.sessions[0]!.matchCount, 1);
    store.close();
  });

  it("FTS 연산자와 따옴표를 글자 그대로 찾는다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user('say "a" AND b*', "2026-01-01T00:00:00Z"),
      user("a b", "2026-01-01T00:00:01Z"),
    ]);
    store.sync(f);
    assert.equal(store.searchOne('"a" AND b*', f).matchCount, 1);
    store.close();
  });

  it("1글자는 LIKE로 찾고 %·_는 글자 그대로다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("50% 할인", "2026-01-01T00:00:00Z"),
      user("500 원", "2026-01-01T00:00:01Z"),
      user("a_b", "2026-01-01T00:00:02Z"),
      user("axb", "2026-01-01T00:00:03Z"),
    ]);
    store.sync(f);
    assert.equal(store.searchOne("%", f).matchCount, 1);
    assert.equal(store.searchOne("_", f).matchCount, 1);
    store.close();
  });

  it("2글자는 보조 색인으로 찾고 %·_·공백은 글자 그대로다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("50% 할인", "2026-01-01T00:00:00Z"),
      user("500 원", "2026-01-01T00:00:01Z"),
      user("a_b", "2026-01-01T00:00:02Z"),
      user("axb", "2026-01-01T00:00:03Z"),
    ]);
    store.sync(f);
    assert.equal(store.searchOne("0%", f).matchCount, 1);
    assert.equal(store.searchOne("_b", f).matchCount, 1);
    assert.equal(store.searchOne('"0 "', f).matchCount, 1);
    assert.equal(store.searchOne("할인", f).matchCount, 1);
    assert.equal(store.searchOne("인할", f).matchCount, 0);
    store.close();
  });

  it("2글자는 비ASCII도 대소문자를 무시한다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("ÉCOLE normale", "2026-01-01T00:00:00Z"),
      user("école", "2026-01-01T00:00:01Z"),
      user("ecole", "2026-01-01T00:00:02Z"),
    ]);
    store.sync(f);
    assert.equal(store.searchOne("éc", f).matchCount, 2);
    assert.equal(store.searchOne("ÉC", f).matchCount, 2);
    assert.equal(store.searchOne("EC", f).matchCount, 1);
    store.close();
  });

  it("2글자는 접으면 길이가 바뀌는 글자도 LIKE로 대신해 찾는다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([user("İx 표기", "2026-01-01T00:00:00Z")]);
    store.sync(f);
    assert.equal(store.searchOne("İx", f).matchCount, 1);
    store.close();
  });

  it("2글자 결과는 LIKE로 센 건수와 같다 (전 세션·한 세션, 이모지 포함)", () => {
    const cache = cacheDir();
    const store = SearchStore.open(cache);
    const bodies = [
      "에러가 났다 에러",
      "고아 페이지",
      "😀😀 emoji pair",
      "ab ab ba",
      "a",
      "",
      "Tab\tand\nnewline",
    ];
    const f = session(
      bodies.map((b, i) => user(b, `2026-01-01T00:00:0${i}Z`, `u${i}`)),
    );
    store.sync(f);
    const raw = new DatabaseSync(path.join(cache, "search-v1.sqlite"), {
      readOnly: true,
    });
    for (const q of [
      "에러",
      "고아",
      "😀😀",
      "ab",
      "ba",
      "a ",
      "\t",
      " e",
      "zz",
    ]) {
      const expected = (
        raw
          .prepare(
            "SELECT count(*) AS c FROM rows WHERE body LIKE ? ESCAPE '\\'",
          )
          .get(`%${q}%`) as { c: number }
      ).c;
      // 공백이 든 2글자는 따옴표로 감싸야 구(phrase) 하나로 찾는다
      const asked = /\s/.test(q) ? `"${q}"` : q;
      assert.equal(store.searchOne(asked, f).matchCount, expected, q);
      const all = store.searchAll(asked, new Set([f]));
      assert.equal(
        all.sessions.reduce((t, x) => t + x.matchCount, 0),
        expected,
        q,
      );
    }
    raw.close();
    store.close();
  });

  it("본문의 첫 NUL 뒤는 저장하지 않고, 두 검색이 같은 글자를 본다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      user("앞부분 ab\u0000뒷부분 cd", "2026-01-01T00:00:00Z"),
    ]);
    store.sync(f);
    for (const q of ["ab", "앞부", "뒷부", "cd", "뒷부분"]) {
      assert.equal(
        store.searchOne(q, f).matchCount,
        q.startsWith("ab") || q.startsWith("앞") ? 1 : 0,
        q,
      );
    }
    store.close();
  });

  it("짝 없는 서로게이트는 U+FFFD로 저장된 글자로 찾는다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([user("x\ud800y z", "2026-01-01T00:00:00Z")]);
    store.sync(f);
    assert.equal(store.searchOne("\ufffdy", f).matchCount, 1);
    assert.equal(store.searchOne("y z", f).matchCount, 1);
    store.close();
  });

  it("덧붙인 줄은 보조 색인에도 더하고, 파일이 교체되면 옛 항목을 지운다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([user("가나 다라", "2026-01-01T00:00:00Z")]);
    store.sync(f);
    appendFileSync(f, JSON.stringify(user("마바 사아", null)) + "\n");
    store.sync(f);
    assert.equal(store.searchOne("가나", f).matchCount, 1);
    assert.equal(store.searchOne("마바", f).matchCount, 1);

    const replacement = session([user("자차 카타", "2026-01-01T00:00:00Z")]);
    renameSync(replacement, f);
    store.sync(f);
    assert.equal(store.searchOne("가나", f).matchCount, 0);
    assert.equal(store.searchOne("마바", f).matchCount, 0);
    assert.equal(store.searchOne("자차", f).matchCount, 1);
    store.close();
  });

  it("세션 안 정렬은 등급 → 최근 순, 시각 없는 행은 등급의 맨 뒤", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([
      toolUse("grep needle", "2026-01-03T00:00:00Z"),
      user("needle old", "2026-01-01T00:00:00Z"),
      user("needle none", null),
      user("needle new", "2026-01-02T00:00:00Z"),
    ]);
    store.sync(f);
    const r = store.searchOne("needle", f);
    assert.deepEqual(
      r.matches.map((m) => [m.tier, m.uuid]),
      [
        ["conversation", "u-needle new"],
        ["conversation", "u-needle old"],
        ["conversation", "u-needle none"],
        ["tool", "t-grep needle"],
      ],
    );
    store.close();
  });

  it("세션 사이 정렬은 최고 등급 → 그 등급의 최근 매치 시각 순", () => {
    const store = SearchStore.open(cacheDir());
    const toolOnly = session([toolUse("needle", "2026-01-09T00:00:00Z")]);
    const older = session([user("needle", "2026-01-01T00:00:00Z")]);
    const newer = session([
      user("needle", "2026-01-02T00:00:00Z"),
      toolUse("needle", "2026-01-08T00:00:00Z"),
    ]);
    for (const f of [toolOnly, older, newer]) store.sync(f);
    const r = store.searchAll("needle", new Set([toolOnly, older, newer]));
    assert.deepEqual(
      r.sessions.map((s) => [s.path, s.bestTier, s.latestAt, s.matchCount]),
      [
        [newer, "conversation", "2026-01-02T00:00:00Z", 2],
        [older, "conversation", "2026-01-01T00:00:00Z", 1],
        [toolOnly, "tool", "2026-01-09T00:00:00Z", 1],
      ],
    );
    assert.equal(r.truncatedSessions, false);
    store.close();
  });

  it("등록되지 않은 경로의 행은 지우지 않고 질의에서만 뺀다", () => {
    const store = SearchStore.open(cacheDir());
    const a = session([user("needle", "2026-01-01T00:00:00Z")]);
    const b = session([user("needle", "2026-01-01T00:00:00Z")]);
    store.sync(a);
    store.sync(b);
    assert.deepEqual(
      store.searchAll("needle", new Set([a])).sessions.map((s) => s.path),
      [a],
    );
    assert.equal(store.searchAll("needle", new Set([a, b])).sessions.length, 2);
    store.close();
  });

  it("세션이 50개를 넘으면 잘린 것을 알린다", () => {
    const store = SearchStore.open(cacheDir());
    const paths = new Set<string>();
    for (let i = 0; i <= SESSIONS_LIMIT; i++) {
      const f = session([user("needle", "2026-01-01T00:00:00Z")]);
      store.sync(f);
      paths.add(f);
    }
    const r = store.searchAll("needle", paths);
    assert.equal(r.sessions.length, SESSIONS_LIMIT);
    assert.equal(r.truncatedSessions, true);
    store.close();
  });

  it("덧붙인 줄만 색인하고, 개행 없는 마지막 조각은 다음 동기화로 미룬다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session(
      [user("first", "2026-01-01T00:00:00Z")],
      JSON.stringify(user("partial", "2026-01-01T00:00:01Z")),
    );
    store.sync(f);
    assert.equal(store.searchOne("partial", f).matchCount, 0);
    appendFileSync(
      f,
      "\n" + JSON.stringify(user("third", "2026-01-01T00:00:02Z")) + "\n",
    );
    store.sync(f);
    assert.equal(store.searchOne("first", f).matchCount, 1);
    assert.equal(store.searchOne("partial", f).matchCount, 1);
    assert.equal(store.searchOne("third", f).matchCount, 1);
    store.close();
  });

  it("파일이 교체되거나 짧아지면 그 파일만 처음부터 다시 색인한다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([user("before-text", "2026-01-01T00:00:00Z")]);
    store.sync(f);
    const replacement = session([user("after-text", "2026-01-01T00:00:00Z")]);
    renameSync(replacement, f);
    store.sync(f);
    assert.equal(store.searchOne("before-text", f).matchCount, 0);
    assert.equal(store.searchOne("after-text", f).matchCount, 1);

    writeFileSync(f, JSON.stringify(user("tiny", null)) + "\n");
    store.sync(f);
    assert.equal(store.searchOne("after-text", f).matchCount, 0);
    assert.equal(store.searchOne("tiny", f).matchCount, 1);
    store.close();
  });

  it("cwd는 세션마다 값당 한 번만 색인한다", () => {
    const store = SearchStore.open(cacheDir());
    const rec = (i: number) => ({ ...user(`m${i}`, null), cwd: "/work/dir" });
    const f = session([rec(1), rec(2)]);
    store.sync(f);
    appendFileSync(f, JSON.stringify(rec(3)) + "\n");
    store.sync(f);
    assert.equal(store.searchOne("/work/dir", f).matchCount, 1);
    store.close();
  });

  it("파일이 사라지면 실패로 기록하고 기존 행은 남긴다", () => {
    const store = SearchStore.open(cacheDir());
    const f = session([user("needle", null)]);
    store.sync(f);
    rmSync(f);
    store.sync(f);
    const [state] = store.states([f]);
    assert.match(state!.failure!, /ENOENT/);
    assert.equal(store.searchOne("needle", f).matchCount, 1);
    store.close();
  });

  it("대화 레코드가 있는데 대화 텍스트가 없으면 suspect", () => {
    const store = SearchStore.open(cacheDir());
    const drift = session([
      { type: "user", uuid: "u", message: { body: "x" } },
    ]);
    const ok = session([user("hi", null)]);
    const noConv = session([{ type: "system", content: "x" }]);
    for (const f of [drift, ok, noConv]) store.sync(f);
    assert.deepEqual(
      store
        .states([drift, ok, noConv, "/never/synced"])
        .map((s) => [s.path, s.suspect]),
      [
        [drift, true],
        [ok, false],
        [noConv, false],
      ],
    );
    store.close();
  });

  it("다시 열면 이전 색인을 이어 쓴다", () => {
    const cache = cacheDir();
    const f = session([user("persisted", null)]);
    const first = SearchStore.open(cache);
    first.sync(f);
    first.close();
    const second = SearchStore.open(cache);
    assert.equal(second.searchOne("persisted", f).matchCount, 1);
    second.close();
  });

  it("스키마 버전이 다르거나 파일이 손상되면 지우고 새로 만든다", () => {
    const cache = cacheDir();
    const f = session([user("stale-row", null)]);
    const store = SearchStore.open(cache);
    store.sync(f);
    store.close();
    const file = path.join(cache, "search-v1.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
    raw.close();
    const reopened = SearchStore.open(cache);
    assert.equal(reopened.searchOne("stale-row", f).matchCount, 0);
    reopened.close();

    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(file + suffix, { force: true });
    }
    writeFileSync(file, "this is not a database");
    const recovered = SearchStore.open(cache);
    recovered.sync(f);
    assert.equal(recovered.searchOne("stale-row", f).matchCount, 1);
    recovered.close();
    assert.ok(existsSync(file));
  });
});

describe("excerptOf", () => {
  it("매치 앞뒤 120 코드 포인트, 잘린 쪽에 …", () => {
    const body = "가".repeat(200) + "Needle" + "나".repeat(200);
    assert.equal(
      excerptOf(body, "needle"),
      "…" + "가".repeat(120) + "Needle" + "나".repeat(120) + "…",
    );
  });

  it("낱말이 여럿이면 본문에서 가장 먼저 나오는 낱말이 기준이다", () => {
    const body = "가".repeat(200) + "beta" + "나".repeat(200) + "alpha";
    assert.equal(
      excerptOf(body, "alpha beta"),
      "…" + "가".repeat(120) + "beta" + "나".repeat(120) + "…",
    );
  });

  it("짧으면 자르지 않는다", () => {
    assert.equal(excerptOf("ab needle cd", "NEEDLE"), "ab needle cd");
  });

  it("서로게이트 쌍을 가르지 않는다", () => {
    const body = "😀".repeat(130) + "x";
    assert.equal(excerptOf(body, "x"), "…" + "😀".repeat(120) + "x");
  });

  it("접기에서 길이가 바뀌면 앞부분을 쓴다", () => {
    const body = "İ".repeat(300);
    assert.equal(excerptOf(body, "i̇"), "İ".repeat(240) + "…");
  });
});

describe("검색 조건", () => {
  const f = () =>
    session([
      user("alpha day1", "2026-01-01T00:00:00Z", "d1"),
      user("alpha day2", "2026-01-02T00:00:00Z", "d2"),
      user("alpha nodate", null, "d3"),
      toolUse("alpha tool", "2026-01-02T00:00:00Z"),
    ]);

  it("기간은 시작 이상·끝 미만이고 시각 없는 행은 날짜 조건에서 빠진다", () => {
    const store = SearchStore.open(cacheDir());
    const file = f();
    store.sync(file);
    const count = (q: string, since: string | null, until: string | null) =>
      store.searchOne(q, file, { since, until, tiers: null }).matchCount;
    // 세 질의 경로(3글자 이상, 2글자, 1글자)가 같은 결과를 낸다
    for (const q of ["alpha", "al", "a"]) {
      assert.equal(count(q, null, null), 4, q);
      assert.equal(count(q, "2026-01-02T00:00:00.000Z", null), 2, q);
      assert.equal(count(q, null, "2026-01-02T00:00:00.000Z"), 1, q);
      assert.equal(
        count(q, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"),
        1,
        q,
      );
    }
    store.close();
  });

  it("종류 조건과 전 세션 검색의 순위·묶음이 조건에 맞는 행만으로 계산된다", () => {
    const store = SearchStore.open(cacheDir());
    const file = f();
    store.sync(file);
    for (const q of ["alpha", "al", "a"]) {
      const tool = { since: null, until: null, tiers: ["tool" as const] };
      assert.equal(store.searchOne(q, file, tool).matchCount, 1, q);
      const all = store.searchAll(q, new Set([file]), tool);
      assert.equal(all.sessions[0]!.bestTier, "tool", q);
      assert.equal(all.sessions[0]!.matchCount, 1, q);
      const none = {
        since: "2027-01-01T00:00:00.000Z",
        until: null,
        tiers: null,
      };
      assert.equal(
        store.searchAll(q, new Set([file]), none).sessions.length,
        0,
        q,
      );
    }
    store.close();
  });

  it("낱말 하나씩 뺀 검색의 세션 수를 세션 수가 많은 순으로 돌려준다", () => {
    const store = SearchStore.open(cacheDir());
    const a = session([user("renew certificate soon", "2026-01-01T00:00:00Z")]);
    const b = session([user("renew payment today", "2026-01-02T00:00:00Z")]);
    const c = session([user("renew payment again", "2026-01-03T00:00:00Z")]);
    for (const file of [a, b, c]) store.sync(file);
    const paths = new Set([a, b, c]);

    assert.equal(
      store.searchAll("renew certificate payment", paths).sessions.length,
      0,
    );
    // 걸리지 않는 검색은 넣지 않는다
    assert.deepEqual(store.relaxedAll("renew certificate payment", paths), [
      { term: "certificate", query: "renew payment", sessionCount: 2 },
      { term: "payment", query: "renew certificate", sessionCount: 1 },
    ]);
    // 낱말이 하나이거나 구(phrase)이거나 걸리는 것이 없으면 비어 있다
    assert.deepEqual(store.relaxedAll("renew", paths), []);
    assert.deepEqual(
      store.relaxedAll('"renew certificate payment"', paths),
      [],
    );
    assert.deepEqual(store.relaxedAll("nothinghere zzqq", paths), []);
    // 낱말이 7개 이상이면 세지 않는다
    assert.deepEqual(store.relaxedAll("a1 a2 a3 a4 a5 a6 renew", paths), []);
    // 등록되지 않은 경로는 세지 않는다
    assert.deepEqual(
      store.relaxedAll("renew certificate payment", new Set([a])),
      [{ term: "payment", query: "renew certificate", sessionCount: 1 }],
    );
    // 종류 조건을 건다
    const toolOnly = { since: null, until: null, tiers: ["tool" as const] };
    assert.deepEqual(
      store.relaxedAll("renew certificate payment", paths, toolOnly),
      [],
    );
    store.close();
  });

  it("종류 조건 때문에 빠진 매치의 수를 세 질의 경로에서 같게 센다", () => {
    const store = SearchStore.open(cacheDir());
    const file = f();
    store.sync(file);
    const conversation = {
      since: null,
      until: null,
      tiers: ["conversation" as const],
    };
    for (const q of ["alpha", "al", "a"]) {
      const one = store.searchOne(q, file, conversation);
      assert.equal(one.matchCount, 3, q);
      assert.equal(one.excludedMatchCount, 1, q);
      assert.equal(store.excludedAll(q, new Set([file]), conversation), 1, q);
      // 종류 조건이 없거나 셋 모두면 빠진 것이 없다
      const none = { since: null, until: null, tiers: null };
      assert.equal(store.searchOne(q, file, none).excludedMatchCount, 0, q);
      const every = {
        since: null,
        until: null,
        tiers: ["conversation" as const, "tool" as const, "meta" as const],
      };
      assert.equal(store.searchOne(q, file, every).excludedMatchCount, 0, q);
      // 기간 조건은 빠진 매치 수에도 걸린다 (도구 매치는 1/2 시각)
      const later = { ...conversation, since: "2026-01-03T00:00:00.000Z" };
      assert.equal(store.searchOne(q, file, later).excludedMatchCount, 0, q);
      // 등록되지 않은 경로의 행은 세지 않는다
      assert.equal(store.excludedAll(q, new Set(), conversation), 0, q);
    }
    store.close();
  });
});

describe("세션 하나 검색의 경로 인덱스", () => {
  const lines = () => [
    user("Alpha beta gamma", "2026-01-01T00:00:00Z", "a1"),
    user("alpha BETA delta", "2026-01-02T00:00:00Z", "a2"),
    user("영상통화 대기열을 비웠다", "2026-01-03T00:00:00Z", "k1"),
    user("100% 확실하다 a_b 와 a-b", "2026-01-04T00:00:00Z", "p1"),
    user('인용 "two words" 문구', "2026-01-05T00:00:00Z", "q1"),
    user("École alpha", "2026-01-06T00:00:00Z", "e1"),
    user("시각 없는 alpha", null, "n1"),
    toolUse("alpha tool run", "2026-01-02T12:00:00Z"),
  ];
  const queries = [
    "alpha",
    "ALPHA",
    "al",
    "a",
    "alpha beta",
    "beta ALPHA delta",
    "영상통화 대기열",
    "대기열",
    "통화",
    "대",
    "100%",
    "a_b",
    '"two words"',
    "two words",
    "École",
    "école",
    "tool run",
    "없는낱말",
  ];
  const filterSets = [
    { since: null, until: null, tiers: null },
    { since: null, until: null, tiers: ["conversation" as const] },
    { since: null, until: null, tiers: ["tool" as const] },
    {
      since: "2026-01-02T00:00:00.000Z",
      until: "2026-01-05T00:00:00.000Z",
      tiers: ["conversation" as const],
    },
    {
      since: null,
      until: null,
      tiers: ["conversation" as const, "tool" as const],
    },
    {
      since: "2026-01-02T00:00:00.000Z",
      until: null,
      tiers: ["conversation" as const],
    },
    {
      since: null,
      until: "2026-01-04T00:00:00.000Z",
      tiers: ["conversation" as const],
    },
  ];

  it("인덱스 경로와 FTS 경로의 매치·건수·제외 건수가 같다", () => {
    const file = session(lines());
    const withIndex = SearchStore.open(cacheDir());
    const withoutIndex = SearchStore.open(cacheDir(), { pathIndex: false });
    withIndex.sync(file);
    withoutIndex.sync(file);
    for (const q of queries) {
      for (const filters of filterSets) {
        const a = withIndex.searchOne(q, file, filters);
        const b = withoutIndex.searchOne(q, file, filters);
        const label = `${q} ${JSON.stringify(filters)}`;
        assert.equal(a.matchCount, b.matchCount, label);
        assert.equal(a.excludedMatchCount, b.excludedMatchCount, label);
        assert.deepEqual(a.matches, b.matches, label);
      }
    }
    withIndex.close();
    withoutIndex.close();
  });

  it("직접 경로에서 종류를 일부만 골라도 매치 수와 빠진 수가 손으로 센 값과 같다", () => {
    const cache = cacheDir();
    const file = session(lines());
    const store = SearchStore.open(cache);
    store.sync(file);
    // 종류 값이 0·1·2 밖인 행은 어느 쪽에도 세지 않는다
    const db = new DatabaseSync(path.join(cache, "search-v1.sqlite"));
    db.prepare(
      "INSERT INTO rows(path, tier, uuid, ts, body) VALUES (?, 7, 'odd', '2026-01-03T00:00:00.000Z', 'alpha odd')",
    ).run(file);
    db.close();
    const count = (q: string, filters: SearchFilters) => {
      const r = store.searchOne(q, file, filters);
      return [r.matchCount, r.matches.length, r.excludedMatchCount];
    };
    const only = (tiers: SearchFilters["tiers"], since = false) => ({
      since: since ? "2026-01-02T00:00:00.000Z" : null,
      until: null,
      tiers,
    });
    assert.deepEqual(count("alpha", only(["conversation"])), [4, 4, 1]);
    assert.deepEqual(count("alpha", only(["conversation"], true)), [2, 2, 1]);
    assert.deepEqual(count("alpha", only(["tool"])), [1, 1, 4]);
    // 셋을 배열로 주면 빠진 것이 없다
    assert.deepEqual(
      count("alpha", only(["conversation", "tool", "meta"])),
      [5, 5, 0],
    );
    // 고르지 않은 종류에만 매치가 있다
    assert.deepEqual(count("tool run", only(["conversation"])), [0, 0, 1]);
    assert.deepEqual(count("없는낱말", only(["conversation"])), [0, 0, 0]);
    store.close();
  });

  it("다른 세션의 행은 섞이지 않는다", () => {
    const mine = session([user("shared needle", "2026-01-01T00:00:00Z", "m1")]);
    const other = session([
      user("shared needle", "2026-01-01T00:00:00Z", "o1"),
      user("shared needle again", "2026-01-02T00:00:00Z", "o2"),
    ]);
    const store = SearchStore.open(cacheDir());
    store.sync(mine);
    store.sync(other);
    assert.equal(store.searchOne("needle", mine).matchCount, 1);
    assert.equal(store.searchOne("needle", other).matchCount, 2);
    store.close();
  });

  it("인덱스를 만들고 FTS 무결성 검사를 통과한다", () => {
    const cache = cacheDir();
    const store = SearchStore.open(cache);
    store.sync(session(lines()));
    store.close();
    const db = new DatabaseSync(path.join(cache, "search-v1.sqlite"));
    const index = db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = 'rows_content_path'",
      )
      .get();
    assert.ok(index);
    // 오류가 있으면 throw한다
    db.exec("INSERT INTO rows(rows) VALUES ('integrity-check')");
    db.close();
  });

  it("인덱스 없이 만든 색인에도 다음 기동에서 인덱스가 생긴다", () => {
    const cache = cacheDir();
    const file = session(lines());
    const first = SearchStore.open(cache, { pathIndex: false });
    first.sync(file);
    first.close();
    const second = SearchStore.open(cache);
    assert.equal(second.searchOne("alpha", file).matchCount, 5);
    second.close();
    const db = new DatabaseSync(path.join(cache, "search-v1.sqlite"));
    assert.ok(
      db
        .prepare(
          "SELECT 1 AS ok FROM sqlite_master WHERE name = 'rows_content_path'",
        )
        .get(),
    );
    db.close();
  });
});

describe("세션 하나 검색의 인덱스 선택", () => {
  const lines = () => [
    user("alpha beta", "2026-01-01T00:00:00Z", "a1"),
    user("한 발 읽었다", "2026-01-02T00:00:00Z", "k1"),
    toolUse("alpha tool", "2026-01-02T12:00:00Z"),
  ];
  const conv = { since: null, until: null, tiers: ["conversation" as const] };
  const dated = {
    since: "2026-01-01T00:00:00.000Z",
    until: "2026-01-09T00:00:00.000Z",
    tiers: ["conversation" as const],
  };

  it("rows_content에 종류 인덱스가 더 있어도 경로 인덱스를 고른다(시각 인덱스와 함께)", () => {
    const cache = cacheDir();
    const file = session(lines());
    const store = SearchStore.open(cache);
    store.sync(file);
    store.close();
    const db = new DatabaseSync(path.join(cache, "search-v1.sqlite"));
    db.exec("CREATE INDEX extra_tier ON rows_content(c1)");
    db.exec("CREATE INDEX extra_ts ON rows_content(c3)");
    const plan = (filters: SearchFilters) => {
      const direct = directOneWhere("alpha", file, filters);
      assert.ok(direct);
      return (
        db
          .prepare(
            `EXPLAIN QUERY PLAN SELECT id FROM rows_content WHERE ${direct.where}`,
          )
          .all(...direct.params) as { detail: string }[]
      )
        .map((r) => r.detail)
        .join(" | ");
    };
    // 종류를 일부만 고른 검색은 종류 조건 없이 훑는다
    const anyTier = { ...dated, tiers: null };
    for (const filters of [conv, dated, anyTier]) {
      const text = plan(filters);
      assert.match(text, /rows_content_path/, text);
      assert.doesNotMatch(text, /extra_tier|extra_ts/, text);
    }
    db.close();
  });

  it("그 인덱스가 있어도 결과가 같고, 실행 중에 경로 인덱스가 사라져도 같다", () => {
    const cache = cacheDir();
    const file = session(lines());
    const store = SearchStore.open(cache);
    store.sync(file);
    const before = store.searchOne("alpha", file, conv);
    const other = new DatabaseSync(path.join(cache, "search-v1.sqlite"));
    other.exec("CREATE INDEX extra_tier ON rows_content(c1)");
    const withExtra = store.searchOne("alpha", file, conv);
    other.exec("DROP INDEX rows_content_path");
    const withoutPath = store.searchOne("alpha", file, conv);
    other.close();
    assert.equal(before.matchCount, 1);
    for (const r of [withExtra, withoutPath]) {
      assert.equal(r.matchCount, before.matchCount);
      assert.deepEqual(r.matches, before.matches);
      assert.equal(r.excludedMatchCount, before.excludedMatchCount);
    }
    store.close();
  });

  it("대소문자가 있는 비ASCII 낱말은 직접 조건을 만들지 않는다", () => {
    assert.equal(directOneWhere("École", "/x", conv), null);
    assert.ok(directOneWhere("한 발 읽", "/x", conv));
  });
});

describe("전 세션 검색의 직접 잇기", () => {
  const lines = () => [
    user("alpha beta 영상통화 대기", "2026-01-01T00:00:00Z", "d1"),
    user("alpha 대기 시간 없음", null, "d2"),
    user("secret manager alpha", "2026-01-03T00:00:00Z", "d3"),
    toolUse("alpha beta 대기 tool", "2026-01-04T00:00:00Z"),
  ];
  const queries = [
    "alpha",
    "대기",
    "alpha 대기",
    "alpha beta",
    '"secret manager"',
    "alpha 음",
    "음",
    "없는낱말 alpha",
  ];
  const base = { since: null, until: null, tiers: null };
  const since = "2026-01-02T00:00:00.000Z";
  const until = "2026-01-04T00:00:00.000Z";
  const filterSets: SearchFilters[] = [
    base,
    { ...base, tiers: ["conversation"] },
    { ...base, tiers: ["conversation", "tool"] },
    { ...base, since },
    { ...base, until },
    { since, until, tiers: ["conversation"] },
  ];

  it("FTS 열로 읽는 검색과 매치·제외 건수·낱말 빼기 결과가 같다", () => {
    const mine = session(lines());
    const unregistered = session(lines());
    const on = SearchStore.open(cacheDir());
    const off = SearchStore.open(cacheDir(), { directJoin: false });
    for (const store of [on, off]) {
      store.sync(mine);
      store.sync(unregistered);
    }
    const paths = new Set([mine]);
    let found = 0;
    for (const q of queries) {
      for (const filters of filterSets) {
        const label = `${q} ${JSON.stringify(filters)}`;
        const a = on.searchAll(q, paths, filters);
        assert.deepEqual(a, off.searchAll(q, paths, filters), label);
        assert.equal(
          on.excludedAll(q, paths, filters),
          off.excludedAll(q, paths, filters),
          label,
        );
        assert.deepEqual(
          on.relaxedAll(q, paths, filters),
          off.relaxedAll(q, paths, filters),
          label,
        );
        found += a.sessions.length;
      }
    }
    assert.ok(found > 0);
    on.close();
    off.close();
  });

  it("내용 테이블에 열이 없으면 0건이 아니라 오류를 던진다", () => {
    const file = session(lines());
    const dir = cacheDir();
    const store = SearchStore.open(dir);
    store.sync(file);
    // 방어 모드가 기본인 Node는 FTS5 그림자 테이블을 못 고치게 한다
    const writable = { defensive: false } as object;
    const db = new DatabaseSync(path.join(dir, "search-v1.sqlite"), writable);
    db.exec("ALTER TABLE rows_content RENAME COLUMN c1 TO renamed");
    db.close();
    assert.throws(() => store.searchAll("alpha", new Set([file])));
    store.close();
  });

  it("1글자 낱말이 없는 전 세션 검색만 내용 테이블에서 읽는다", () => {
    const file = session(lines());
    const store = SearchStore.open(cacheDir(), { pathIndex: false });
    store.sync(file);
    const prepare = mock.method(DatabaseSync.prototype, "prepare");
    const usesContent = (run: () => unknown) => {
      prepare.mock.resetCalls();
      run();
      return prepare.mock.calls.some((c) =>
        String(c.arguments[0]).includes("rows_content"),
      );
    };
    const paths = new Set([file]);
    assert.equal(
      usesContent(() => store.searchAll("alpha", paths)),
      true,
    );
    assert.equal(
      usesContent(() => store.searchAll("대기", paths)),
      true,
    );
    assert.equal(
      usesContent(() => store.searchAll("alpha 음", paths)),
      false,
    );
    assert.equal(
      usesContent(() => store.searchOne("alpha", file)),
      false,
    );
    prepare.mock.restore();
    store.close();
  });
});

describe("덜 친 마지막 글자", () => {
  const texts = [
    "글을 하늘에 두었다",
    "하나만 간 것",
    "하ㄴ 이라고 쳤다",
    "하기 계획",
    "하 늘 은 띄어 썼다",
    "내려 두었다가 다시 하늘",
    "abc*[하늘",
  ];
  const lines = texts.map((t, i) =>
    user(t, `2026-01-01T00:00:0${i}Z`, `u${i}`),
  );
  const cases: [string, string[]][] = [
    ["하ㄴ", ["u0", "u1", "u2", "u5", "u6"]],
    ["두었ㄷ", ["u0", "u5"]],
    ["두었ㅇ", []],
    ["다시 하ㄴ", ["u5"]],
    ["글을 하ㄴ", ["u0"]],
    ["내려 두었다가 다시 하ㄴ", ["u5"]],
    ['"하ㄴ"', ["u2"]],
    ["abc*[하ㄴ", ["u6"]],
  ];

  for (const directJoin of [true, false]) {
    it(`세션 하나와 전 세션이 같은 행을 찾는다 (직접 잇기 ${directJoin})`, () => {
      const store = SearchStore.open(cacheDir(), { directJoin });
      const f = session(lines);
      store.sync(f);
      for (const [query, expected] of cases) {
        const one = store.searchOne(query, f);
        assert.deepEqual(
          one.matches.map((m) => m.uuid).sort(),
          expected,
          query,
        );
        const all = store.searchAll(query, new Set([f]));
        assert.deepEqual(
          all.sessions.flatMap((x) => x.matches.map((m) => m.uuid)).sort(),
          expected,
          query,
        );
      }
      store.close();
    });
  }
});
