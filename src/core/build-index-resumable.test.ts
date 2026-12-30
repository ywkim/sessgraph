import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildIndexDetailed, buildIndexResumable } from "./build-index.js";
import type { IndexResult } from "./types.js";

const line = (uuid: string, parentUuid: string | null) =>
  JSON.stringify({ uuid, parentUuid, type: "user" }) + "\n";

function withFile(body: (file: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-resume-"));
  try {
    body(path.join(dir, "s.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const timeless = ({ durationMs: _, ...rest }: IndexResult) => rest;

function assertSameAsFull(
  file: string,
  result: ReturnType<typeof buildIndexResumable>,
): void {
  const full = buildIndexDetailed(file);
  assert.deepEqual(timeless(result.index), timeless(full.index));
  assert.deepEqual([...result.nodes], [...full.nodes]);
}

test("덧붙은 줄만 이어 읽어도 전체를 읽은 것과 같다", () => {
  withFile((file) => {
    writeFileSync(file, line("a", null) + line("b", "a") + "깨진 줄\n");
    const first = buildIndexResumable(file);
    // 옛 줄과 새 줄에 걸친 중복 uuid, 부모가 갈리는 중복, 고아, 깨진 줄
    appendFileSync(
      file,
      line("b", "a") + line("c", "b") + line("a", "c") + "{\n" + line("d", "x"),
    );
    const second = buildIndexResumable(file, first.checkpoint);
    assert.equal(second.resumed, true);
    assertSameAsFull(file, second);
    // 앞 결과는 뒤의 읽기에 바뀌지 않는다
    assert.deepEqual(first.index.malformedLines, [3]);
  });
});

test("앞부분이 바뀌고 커졌으면 처음부터 다시 읽는다", () => {
  withFile((file) => {
    writeFileSync(file, line("a", null) + line("b", "a"));
    const first = buildIndexResumable(file);
    writeFileSync(file, line("a", null) + line("z", "a") + line("c", "z"));
    const second = buildIndexResumable(file, first.checkpoint);
    assert.equal(second.resumed, false);
    assertSameAsFull(file, second);
  });
});

test("파일이 줄었으면 처음부터 다시 읽는다", () => {
  withFile((file) => {
    writeFileSync(file, line("a", null) + line("b", "a"));
    const first = buildIndexResumable(file);
    writeFileSync(file, line("a", null));
    const second = buildIndexResumable(file, first.checkpoint);
    assert.equal(second.resumed, false);
    assertSameAsFull(file, second);
  });
});

test("개행 없이 끝난 파일은 이어 읽을 지점을 남기지 않는다", () => {
  withFile((file) => {
    writeFileSync(file, line("a", null) + '{"uuid":"b","parent');
    const first = buildIndexResumable(file);
    assert.equal(first.checkpoint, null);
    assertSameAsFull(file, first);
  });
});

test("한 번 쓴 지점은 다시 쓰지 않는다", () => {
  withFile((file) => {
    writeFileSync(file, line("a", null) + line("b", "a"));
    const first = buildIndexResumable(file);
    appendFileSync(file, line("c", "b"));
    buildIndexResumable(file, first.checkpoint);
    const again = buildIndexResumable(file, first.checkpoint);
    assert.equal(again.resumed, false);
    assertSameAsFull(file, again);
  });
});
