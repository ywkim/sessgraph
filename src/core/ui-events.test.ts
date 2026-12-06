import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_MS_SINCE_LIST,
  MAX_ROW_INDEX,
  parseUiClick,
  uiClickParams,
  UI_TARGETS,
  type UiClickEvent,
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
