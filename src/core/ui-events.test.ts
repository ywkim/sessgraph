import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_GROUP_COUNT,
  MAX_MS_SINCE_LIST,
  MAX_ROW_INDEX,
  parseUiClick,
  parseUiEvent,
  parseUiLeave,
  parseUiSearchLeave,
  uiClickParams,
  uiLeaveParams,
  uiSearchLeaveParams,
  UI_TARGETS,
  type UiClickEvent,
  type UiLeaveEvent,
  type UiSearchLeaveEvent,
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

const SEARCH_ID = "0123456789abcdef";
const searchLeave = (rest: string) =>
  `type=search-leave&searchId=${SEARCH_ID}&${rest}`;
const parseSearchLeave = (query: string) => {
  const params = new URLSearchParams(query);
  return parseUiSearchLeave((name) => params.get(name));
};

test("parseUiSearchLeave: 값이 모두 있으면 받고 end는 open·requery·hide만 받는다", () => {
  const good = "initialMaxGroup=1&maxGroup=6&groups=20&msShown=9000";
  for (const end of ["open", "requery", "hide"] as const) {
    assert.deepEqual(parseSearchLeave(searchLeave(`${good}&end=${end}`)), {
      ok: true,
      event: {
        type: "search-leave",
        searchId: SEARCH_ID,
        initialMaxGroup: 1,
        maxGroup: 6,
        groups: 20,
        msShown: 9000,
        end,
      },
    });
  }
  // 내려갈 묶음이 없던 열람(첫 화면에 묶음이 모두 걸침)도 받는다
  assert.equal(
    parseSearchLeave(
      searchLeave("initialMaxGroup=2&maxGroup=2&groups=3&msShown=0&end=hide"),
    ).ok,
    true,
  );
  assert.equal(parseSearchLeave(searchLeave(`${good}&end=nope`)).ok, false);
  // end는 이 종류에서 필수다(#107의 leave와 달리 옛 페이지가 없다)
  assert.equal(parseSearchLeave(searchLeave(good)).ok, false);
});

test("parseUiSearchLeave: 모자란 값·잘못된 searchId·상한·순서·다른 종류의 값은 거부한다", () => {
  const ok = "initialMaxGroup=1&maxGroup=6&groups=20&msShown=9000&end=hide";
  const bad = (query: string) =>
    assert.equal(parseSearchLeave(query).ok, false, query);
  bad(searchLeave("maxGroup=6&groups=20&msShown=9000&end=hide"));
  bad(searchLeave("initialMaxGroup=1&maxGroup=6&groups=20&end=hide"));
  // searchId: 없거나, 대문자·길이·글자가 틀림
  bad(`type=search-leave&${ok}`);
  for (const id of [
    "0123456789ABCDEF",
    "0123456789abcde",
    "0123456789abcdefa",
    "0123456789abcdeg",
  ]) {
    bad(`type=search-leave&searchId=${id}&${ok}`);
  }
  // 상한·순서: 얕아진 깊이, groups 0, maxGroup이 groups 이상, 상한 초과
  bad(searchLeave("initialMaxGroup=6&maxGroup=5&groups=20&msShown=1&end=hide"));
  bad(searchLeave("initialMaxGroup=0&maxGroup=0&groups=0&msShown=1&end=hide"));
  bad(
    searchLeave("initialMaxGroup=0&maxGroup=20&groups=20&msShown=1&end=hide"),
  );
  bad(
    searchLeave(
      `initialMaxGroup=0&maxGroup=0&groups=${MAX_GROUP_COUNT + 1}&msShown=1&end=hide`,
    ),
  );
  bad(
    searchLeave(
      `initialMaxGroup=0&maxGroup=0&groups=3&msShown=${MAX_MS_SINCE_LIST + 1}&end=hide`,
    ),
  );
  // 클릭·목록 떠남 전용 값이 남으면 거부한다
  for (const extra of [
    "target=other",
    "reacted=0",
    "rowIndex=3",
    "msSinceList=1",
    "filtered=0",
    "initialMaxRow=1",
    "maxRow=2",
    "msOnList=3",
  ]) {
    bad(`${searchLeave(ok)}&${extra}`);
  }
  assert.equal(parseSearchLeave(`type=leave&${ok}`).ok, false);
});

test("uiSearchLeaveParams: 보낸 질의를 parseUiSearchLeave가 그대로 되읽는다", () => {
  const event: UiSearchLeaveEvent = {
    type: "search-leave",
    searchId: SEARCH_ID,
    initialMaxGroup: 2,
    maxGroup: 11,
    groups: 50,
    msShown: 123456,
    end: "requery",
  };
  assert.deepEqual(parseSearchLeave(uiSearchLeaveParams(event).toString()), {
    ok: true,
    event,
  });
});

test("parseUiEvent: search-leave를 읽고, 안내 문구가 세 종류를 말하며, 기존 click·leave 읽기는 그대로다", () => {
  const get = (query: string) => {
    const params = new URLSearchParams(query);
    return parseUiEvent((name) => params.get(name));
  };
  assert.equal(
    get(searchLeave("initialMaxGroup=0&maxGroup=3&groups=9&msShown=5&end=open"))
      .ok,
    true,
  );
  const unknown = get("type=scroll");
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.error, /click, leave, search-leave/);
  // #107의 leave: 같은 입력이 같은 값으로 읽히고, 새 종류의 값이 섞이면 거부한다
  assert.deepEqual(
    get(
      "type=leave&initialMaxRow=4&maxRow=22&filtered=1&msOnList=23695&end=hide",
    ),
    {
      ok: true,
      event: {
        type: "leave",
        initialMaxRow: 4,
        maxRow: 22,
        filtered: true,
        msOnList: 23695,
        end: "hide",
      },
    },
  );
  const base = "type=leave&initialMaxRow=4&maxRow=22&filtered=1&msOnList=1";
  for (const extra of [
    `searchId=${SEARCH_ID}`,
    "initialMaxGroup=1",
    "maxGroup=2",
    "groups=3",
    "msShown=4",
  ]) {
    assert.equal(get(`${base}&${extra}`).ok, false, extra);
  }
  // 클릭: 값이 그대로 읽히고 search-leave 값이 이벤트에 새지 않는다
  assert.deepEqual(get("type=click&target=other&reacted=1"), {
    ok: true,
    event: { type: "click", target: "other", reacted: true },
  });
});
