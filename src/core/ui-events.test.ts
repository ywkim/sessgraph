import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_MS_SINCE_LIST,
  MAX_ROW_INDEX,
  parseUiClick,
  parseUiEvent,
  parseUiLeave,
  uiClickParams,
  uiLeaveParams,
  UI_TARGETS,
  type UiClickEvent,
  type UiLeaveEvent,
} from "./ui-events.js";

function parse(query: string) {
  const params = new URLSearchParams(query);
  return parseUiClick((name) => params.get(name));
}

test("parseUiClick: session-item은 세 값이 모두 있어야 받는다", () => {
  assert.deepEqual(
    parse(
      "type=click&target=session-item&reacted=1&rowIndex=7&filtered=0&msSinceList=1500",
    ),
    {
      ok: true,
      event: {
        type: "click",
        target: "session-item",
        reacted: true,
        rowIndex: 7,
        filtered: false,
        msSinceList: 1500,
      },
    },
  );
  assert.equal(parse("type=click&target=session-item&reacted=1").ok, false);
  assert.equal(
    parse("type=click&target=session-item&reacted=1&rowIndex=7&filtered=0").ok,
    false,
  );
});

test("parseUiClick: 다른 대상은 반응 유무만 받고 session-item 값이 오면 거부한다", () => {
  assert.deepEqual(parse("type=click&target=search-heading&reacted=0"), {
    ok: true,
    event: { type: "click", target: "search-heading", reacted: false },
  });
  assert.equal(
    parse("type=click&target=search-heading&reacted=0&rowIndex=1").ok,
    false,
  );
});

test("parseUiClick: 열거·상한·형식을 벗어나면 거부한다", () => {
  assert.equal(parse("type=scroll&target=other&reacted=0").ok, false);
  assert.equal(
    parse("type=click&target=%EC%A0%9C%EB%AA%A9&reacted=0").ok,
    false,
  );
  assert.equal(parse("type=click&target=other&reacted=yes").ok, false);
  assert.equal(parse("type=click&target=other").ok, false);
  const item = (row: string, ms: string) =>
    parse(
      `type=click&target=session-item&reacted=0&rowIndex=${row}&filtered=0&msSinceList=${ms}`,
    ).ok;
  assert.equal(item(String(MAX_ROW_INDEX), String(MAX_MS_SINCE_LIST)), true);
  assert.equal(item(String(MAX_ROW_INDEX + 1), "0"), false);
  assert.equal(item("0", String(MAX_MS_SINCE_LIST + 1)), false);
  assert.equal(item("-1", "0"), false);
  assert.equal(item("1.5", "0"), false);
  assert.equal(item("abc", "0"), false);
});

test("uiClickParams: 보낸 질의를 parseUiClick이 그대로 되읽는다", () => {
  const events: UiClickEvent[] = [
    ...UI_TARGETS.filter((t) => t !== "session-item").map(
      (target): UiClickEvent => ({
        type: "click",
        target,
        reacted: target === "other",
      }),
    ),
    {
      type: "click",
      target: "session-item",
      reacted: true,
      rowIndex: 0,
      filtered: true,
      msSinceList: 0,
    },
  ];
  for (const event of events) {
    const params = uiClickParams(event);
    assert.deepEqual(
      parseUiClick((name) => params.get(name)),
      { ok: true, event },
    );
  }
});

function parseLeave(query: string) {
  const params = new URLSearchParams(query);
  return parseUiLeave((name) => params.get(name));
}

test("parseUiLeave: 네 값이 모두 있어야 받는다", () => {
  assert.deepEqual(
    parseLeave("type=leave&initialMaxRow=8&maxRow=40&filtered=1&msOnList=9000"),
    {
      ok: true,
      event: {
        type: "leave",
        initialMaxRow: 8,
        maxRow: 40,
        filtered: true,
        msOnList: 9000,
      },
    },
  );
  assert.equal(
    parseLeave("type=leave&initialMaxRow=8&maxRow=40&filtered=1").ok,
    false,
  );
  assert.equal(
    parseLeave("type=leave&maxRow=40&filtered=1&msOnList=1").ok,
    false,
  );
  assert.equal(parseLeave("type=leave").ok, false);
});

test("parseUiLeave: 클릭 전용 값이 남거나 상한·순서·형식을 벗어나면 거부한다", () => {
  const leave = (extra: string, init = "8", max = "8", ms = "1") =>
    parseLeave(
      `type=leave&initialMaxRow=${init}&maxRow=${max}&filtered=0&msOnList=${ms}${extra}`,
    ).ok;
  assert.equal(leave(""), true);
  assert.equal(leave("&target=other"), false);
  assert.equal(leave("&reacted=1"), false);
  assert.equal(leave("&rowIndex=1"), false);
  assert.equal(leave("&msSinceList=1"), false);
  // 가장 깊은 순서가 첫 화면보다 얕을 수는 없다
  assert.equal(leave("", "8", "7"), false);
  assert.equal(
    leave("", "0", String(MAX_ROW_INDEX), String(MAX_MS_SINCE_LIST)),
    true,
  );
  assert.equal(leave("", "0", String(MAX_ROW_INDEX + 1)), false);
  assert.equal(leave("", "0", "0", String(MAX_MS_SINCE_LIST + 1)), false);
  assert.equal(leave("", "-1", "0"), false);
  assert.equal(leave("", "0", "1.5"), false);
  assert.equal(
    parseLeave("type=leave&initialMaxRow=0&maxRow=0&filtered=yes&msOnList=1")
      .ok,
    false,
  );
  assert.equal(
    parseLeave("type=click&initialMaxRow=0&maxRow=0&filtered=0&msOnList=1").ok,
    false,
  );
});

test("parseUiEvent: type에 따라 click·leave로 읽고 다른 type은 거부한다", () => {
  const read = (query: string) => {
    const params = new URLSearchParams(query);
    return parseUiEvent((name) => params.get(name));
  };
  assert.deepEqual(read("type=click&target=other&reacted=1"), {
    ok: true,
    event: { type: "click", target: "other", reacted: true },
  });
  assert.deepEqual(
    read("type=leave&initialMaxRow=3&maxRow=3&filtered=0&msOnList=20"),
    {
      ok: true,
      event: {
        type: "leave",
        initialMaxRow: 3,
        maxRow: 3,
        filtered: false,
        msOnList: 20,
      },
    },
  );
  assert.equal(read("type=scroll&target=other&reacted=0").ok, false);
  assert.equal(read("target=other&reacted=0").ok, false);
});

test("uiLeaveParams: 보낸 질의를 parseUiLeave가 그대로 되읽는다", () => {
  const event: UiLeaveEvent = {
    type: "leave",
    initialMaxRow: 12,
    maxRow: 300,
    filtered: false,
    msOnList: 45_000,
  };
  const params = uiLeaveParams(event);
  assert.deepEqual(
    parseUiLeave((name) => params.get(name)),
    { ok: true, event },
  );
});

test("parseUiLeave: end는 open·hide만 받고 없어도 받는다", () => {
  const base = "type=leave&initialMaxRow=1&maxRow=2&filtered=0&msOnList=5";
  const open = parseLeave(`${base}&end=open`);
  assert.equal(open.ok && open.event.end, "open");
  const hide = parseLeave(`${base}&end=hide`);
  assert.equal(hide.ok && hide.event.end, "hide");
  const none = parseLeave(base);
  assert.equal(none.ok && none.event.end, undefined);
  assert.equal(parseLeave(`${base}&end=close`).ok, false);
});

test("uiLeaveParams: end를 실어 되읽는다", () => {
  const event: UiLeaveEvent = {
    type: "leave",
    initialMaxRow: 1,
    maxRow: 2,
    filtered: true,
    msOnList: 5,
    end: "open",
  };
  const params = uiLeaveParams(event);
  assert.deepEqual(
    parseUiLeave((name) => params.get(name)),
    { ok: true, event },
  );
});
