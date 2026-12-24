import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeptResults } from "./kept-results.js";

function setup() {
  const calls: string[] = [];
  const box = {
    childNodes: [] as string[],
    replaceChildren(...nodes: string[]) {
      this.childNodes = nodes;
    },
  };
  const kept = createKeptResults<string>(box, {
    ended: (end) => calls.push(`${end}:${box.childNodes.join(",")}`),
  });
  /** 전 세션 검색 하나가 끝까지 그려진 상태 */
  const search = (result: string) => {
    const current = kept.begin();
    box.replaceChildren("찾는 중");
    kept.searching();
    box.replaceChildren(result);
    const note = { hidden: true };
    kept.settled(note);
    return { current, note };
  };
  return { box, calls, kept, search };
}

test("목록으로 돌아오면 같은 결과가 다시 보이고 안내 줄이 드러난다", () => {
  const { box, kept, search } = setup();
  const { note } = search("결과 A");
  assert.equal(note.hidden, true);
  kept.openSession();
  assert.deepEqual(box.childNodes, []);
  kept.showList();
  assert.deepEqual(box.childNodes, ["결과 A"]);
  assert.equal(note.hidden, false);
});

test("세션 안 검색과 세션 사이 이동을 거쳐도 전 세션 결과가 남는다", () => {
  const { box, kept, search } = setup();
  search("결과 A");
  kept.openSession();
  kept.begin();
  box.replaceChildren("찾는 중");
  kept.searching();
  box.replaceChildren("세션 안 결과");
  kept.settled();
  kept.openSession();
  assert.deepEqual(box.childNodes, []);
  kept.showList();
  assert.deepEqual(box.childNodes, ["결과 A"]);
});

test("새 전 세션 검색이 남긴 결과를 바꾸고 앞 요청은 마지막이 아니다", () => {
  const { box, kept, search } = setup();
  const first = search("결과 A");
  kept.openSession();
  kept.showList();
  const second = search("결과 B");
  assert.equal(first.current(), false);
  assert.equal(second.current(), true);
  kept.openSession();
  kept.showList();
  assert.deepEqual(box.childNodes, ["결과 B"]);
});

test("찾는 중에 세션을 열면 늦은 응답을 버리고 대기 줄을 남기지 않는다", () => {
  const { box, kept } = setup();
  const current = kept.begin();
  box.replaceChildren("찾는 중");
  kept.searching();
  kept.openSession();
  assert.equal(current(), false);
  kept.showList();
  assert.deepEqual(box.childNodes, []);
});

test("세는 중에 세션을 열면 그 줄을 확인하지 않았다고 바꿔 적는다", () => {
  const { kept, search } = setup();
  search("결과 A");
  const line = { textContent: "도구 건수를 세는 중…" };
  kept.counting(line, "도구 건수는 확인하지 않았습니다");
  kept.openSession();
  assert.equal(line.textContent, "도구 건수는 확인하지 않았습니다");
});

test("세기가 끝난 줄은 건드리지 않는다", () => {
  const { kept, search } = setup();
  search("결과 A");
  const line = { textContent: "도구에도 1건 더 있습니다" };
  kept.counting(line, "도구 건수는 확인하지 않았습니다");
  kept.counted();
  kept.openSession();
  assert.equal(line.textContent, "도구에도 1건 더 있습니다");
});

test("열람 끝은 결과를 떼기 전에 보내고, 복귀는 아무것도 보내지 않는다", () => {
  const { calls, kept, search } = setup();
  search("결과 A");
  calls.length = 0;
  kept.openSession();
  kept.showList();
  assert.deepEqual(calls, ["open:결과 A"]);
});

test("목록에 머문 채 목록이 다시 그려져도 결과를 지우지 않는다", () => {
  const { box, kept, search } = setup();
  search("결과 A");
  kept.showList();
  assert.deepEqual(box.childNodes, ["결과 A"]);
});
