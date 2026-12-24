import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JOB_LIMIT, noteJob, queuedBehind, type Job } from "./queued-behind.js";

const job = (kind: string, start: number, end: number): Job => ({
  kind,
  start,
  end,
});

describe("queuedBehind", () => {
  it("기다린 구간과 겹친 만큼만 종류별로 더한다", () => {
    const jobs = [
      job("idle", 0, 50), // 보내기 전에 끝남
      job("all", 90, 130), // 보낸 시각에 걸침: 30
      job("excluded", 130, 170), // 통째로: 40
      job("all", 170, 250), // 처리를 시작한 시각에 걸침: 30
    ];
    assert.deepEqual(queuedBehind(jobs, 100, 200), { all: 60, excluded: 40 });
  });

  it("기다리지 않았으면 빈 객체고, 장부가 보낸 시각까지 닿지 못하면 닿은 데까지만 센다", () => {
    assert.deepEqual(queuedBehind([], 100, 130), {});
    assert.deepEqual(queuedBehind([job("all", 0, 100)], 100, 100), {});
    assert.deepEqual(queuedBehind([job("one", 150, 200)], 100, 200), {
      one: 50,
    });
  });

  it("보낸 시각이 수가 아니면 undefined다", () => {
    for (const sentAt of [undefined, null, "100", NaN, Infinity]) {
      assert.equal(queuedBehind([job("all", 0, 100)], sentAt, 100), undefined);
    }
  });
});

describe("noteJob", () => {
  it("끝난 시각을 적고 최근 JOB_LIMIT개만 든다", () => {
    const jobs: Job[] = [];
    for (let i = 0; i < JOB_LIMIT + 5; i++) noteJob(jobs, "idle", i);
    assert.equal(jobs.length, JOB_LIMIT);
    assert.equal(jobs[0]?.start, 5);
    assert.ok((jobs.at(-1)?.end ?? 0) >= Date.now() - 1000);
  });
});
