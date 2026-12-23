import { test } from "node:test";
import assert from "node:assert/strict";
import type { VNode } from "preact";
import { DecisionPanel, guardedPoll } from "./decision-panel.js";

function findAll(node: unknown, match: (v: VNode) => boolean): VNode[] {
  if (Array.isArray(node)) return node.flatMap((n) => findAll(n, match));
  if (node === null || typeof node !== "object") return [];
  const vnode = node as VNode<{ children?: unknown }>;
  const here = match(vnode) ? [vnode] : [];
  return [...here, ...findAll(vnode.props.children, match)];
}

test("질문이 없고 오류도 없으면 그리지 않는다", () => {
  assert.equal(
    DecisionPanel({ decisions: [], error: null, onChoose: () => {} }),
    null,
  );
});

test("보기마다 버튼이 있고 고른 답이 눌린 상태이며 누르면 id와 값을 넘긴다", () => {
  const calls: string[][] = [];
  const tree = DecisionPanel({
    decisions: [
      {
        id: "f1",
        rev: "abc",
        title: "잠금 대기",
        options: [
          { value: "code", label: "고침" },
          { value: "hold", label: "둠" },
        ],
        answer: { value: "hold", at: "2026-12-21T00:00:00Z" },
      },
    ],
    error: null,
    onChoose: (id, rev, value) => calls.push([id, rev, value]),
  });
  const buttons = findAll(tree, (v) => v.type === "button") as VNode<{
    "aria-pressed": boolean;
    onClick: () => void;
  }>[];
  assert.equal(buttons.length, 2);
  assert.deepEqual(
    buttons.map((b) => b.props["aria-pressed"]),
    [false, true],
  );
  buttons[0]!.props.onClick();
  assert.deepEqual(calls, [["f1", "abc", "code"]]);
});

test("주기 읽기는 가려진 탭이면 건너뛴다", async () => {
  let loads = 0;
  let visible = false;
  const poll = guardedPoll(
    () => {
      loads += 1;
      return Promise.resolve();
    },
    () => visible,
  );
  assert.equal(await poll(), false);
  assert.equal(loads, 0);
  visible = true;
  assert.equal(await poll(), true);
  assert.equal(loads, 1);
});

test("주기 읽기는 앞선 읽기가 끝나기 전에는 겹치지 않고 실패해도 다음에 다시 읽는다", async () => {
  let loads = 0;
  let release: () => void = () => {};
  let fail = false;
  const poll = guardedPoll(
    () => {
      loads += 1;
      if (fail) return Promise.reject(new Error("x"));
      return new Promise<void>((r) => {
        release = r;
      });
    },
    () => true,
  );
  const first = poll();
  assert.equal(await poll(), false);
  assert.equal(loads, 1);
  release();
  assert.equal(await first, true);
  fail = true;
  await assert.rejects(poll());
  fail = false;
  const again = poll();
  assert.equal(loads, 3);
  release();
  assert.equal(await again, true);
});
