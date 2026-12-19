import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_MS_SINCE_LIST, MAX_ROW_INDEX } from "../core/ui-events.js";
import {
  deepestVisibleRow,
  leaveEvent,
  startVisit,
  withFilterInput,
  withRow,
} from "./list-leave-log.js";

/** 높이 50인 항목이 `scrollTop`만큼 올라간 목록의 위쪽 끝 */
const topOf = (scrollTop: number) => (index: number) => index * 50 - scrollTop;

test("deepestVisibleRow: 위쪽 끝이 창 아래 끝보다 위에 있는 가장 깊은 항목을 고른다", () => {
  // 창 높이 400: 위쪽 끝 0~350인 항목 0~7이 걸친다
  assert.equal(deepestVisibleRow(1000, topOf(0), 400), 7);
  // 위쪽 끝이 정확히 창 아래 끝이면 아직 보이지 않는다
  assert.equal(deepestVisibleRow(1000, topOf(0), 350), 6);
  assert.equal(deepestVisibleRow(1000, topOf(0), 351), 7);
  // 1000px 내리면 항목 27(위쪽 끝 350)까지 걸친다
  assert.equal(deepestVisibleRow(1000, topOf(1000), 400), 27);
});

test("deepestVisibleRow: 항목이 창보다 적으면 마지막 항목, 없거나 모두 창 아래면 -1", () => {
  assert.equal(deepestVisibleRow(3, topOf(0), 400), 2);
  assert.equal(deepestVisibleRow(1, topOf(0), 400), 0);
  assert.equal(deepestVisibleRow(0, topOf(0), 400), -1);
  assert.equal(
    deepestVisibleRow(10, (index) => 500 + index * 50, 400),
    -1,
  );
});

test("열람: 더 깊이 걸친 순서만 올리고 얕아지지 않는다", () => {
  let visit = startVisit(100, 7);
  assert.deepEqual(visit, {
    shownAt: 100,
    initialMaxRow: 7,
    maxRow: 7,
    filtered: false,
  });
  visit = withRow(visit, 27);
  visit = withRow(visit, 3);
  assert.equal(visit.maxRow, 27);
  assert.equal(visit.initialMaxRow, 7);
  // 필터로 항목이 모두 가려져 -1이 재어져도 그대로다
  assert.equal(withRow(visit, -1), visit);
  assert.equal(withRow(visit, MAX_ROW_INDEX + 5).maxRow, MAX_ROW_INDEX);
});

test("열람: 항목이 하나도 안 걸친 채 시작하면 0으로 둔다", () => {
  assert.equal(startVisit(0, -1).initialMaxRow, 0);
});

test("열람: 필터 입력은 한 번이라도 비어 있지 않았으면 지워도 참으로 남는다", () => {
  let visit = startVisit(0, 5);
  assert.equal(withFilterInput(visit, ""), visit);
  visit = withFilterInput(visit, "가");
  assert.equal(visit.filtered, true);
  assert.equal(withFilterInput(visit, "").filtered, true);
});

test("leaveEvent: 머문 시간은 그려진 시각부터 재고 상한에서 자른다", () => {
  const visit = withFilterInput(withRow(startVisit(1000, 7), 40), "x");
  assert.deepEqual(leaveEvent(visit, 5200.4, "hide"), {
    type: "leave",
    initialMaxRow: 7,
    maxRow: 40,
    filtered: true,
    msOnList: 4200,
    end: "hide",
  });
  assert.equal(
    leaveEvent(visit, 1000 + MAX_MS_SINCE_LIST + 1, "open").msOnList,
    MAX_MS_SINCE_LIST,
  );
  assert.equal(leaveEvent(visit, 900, "open").msOnList, 0);
});
