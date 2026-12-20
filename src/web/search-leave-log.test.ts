import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_GROUP_COUNT, MAX_MS_SINCE_LIST } from "../core/ui-events.js";
import {
  searchLeaveEvent,
  startResultsVisit,
  withGroup,
} from "./search-leave-log.js";

const ID = "0123456789abcdef";

test("startResultsVisit: 첫 화면에 걸친 묶음으로 시작하고 범위 안으로 맞춘다", () => {
  assert.deepEqual(startResultsVisit(ID, 100, 20, 3), {
    searchId: ID,
    shownAt: 100,
    groups: 20,
    initialMaxGroup: 3,
    maxGroup: 3,
  });
  // 첫 묶음조차 창 아래(-1)면 0으로 센다
  assert.equal(startResultsVisit(ID, 0, 20, -1).initialMaxGroup, 0);
  // 묶음 수보다 깊을 수 없다
  assert.equal(startResultsVisit(ID, 0, 5, 9).initialMaxGroup, 4);
  assert.equal(startResultsVisit(ID, 0, 0, 0).groups, 1);
  assert.equal(
    startResultsVisit(ID, 0, MAX_GROUP_COUNT + 5, 0).groups,
    MAX_GROUP_COUNT,
  );
});

test("withGroup: 더 깊이 걸친 묶음만 올리고 얕아지거나 묶음 수를 넘지 않는다", () => {
  let visit = startResultsVisit(ID, 0, 10, 2);
  const same = withGroup(visit, 1);
  assert.equal(same, visit);
  assert.equal(withGroup(visit, -1), visit);
  visit = withGroup(visit, 6);
  assert.equal(visit.maxGroup, 6);
  assert.equal(visit.initialMaxGroup, 2);
  assert.equal(withGroup(visit, 4).maxGroup, 6);
  assert.equal(withGroup(visit, 99).maxGroup, 9);
});

test("searchLeaveEvent: 검색 줄과 잇는 searchId·깊이·묶음 수·머문 시간·끝낸 방식을 싣는다", () => {
  const visit = withGroup(startResultsVisit(ID, 1000, 12, 1), 7);
  assert.deepEqual(searchLeaveEvent(visit, 4500.4, "requery"), {
    type: "search-leave",
    searchId: ID,
    initialMaxGroup: 1,
    maxGroup: 7,
    groups: 12,
    msShown: 3500,
    end: "requery",
  });
  // 시계가 거꾸로 가도 0, 하루를 넘으면 상한
  assert.equal(searchLeaveEvent(visit, 500, "hide").msShown, 0);
  assert.equal(
    searchLeaveEvent(visit, 1000 + MAX_MS_SINCE_LIST * 2, "open").msShown,
    MAX_MS_SINCE_LIST,
  );
});
