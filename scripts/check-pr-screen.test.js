import { test } from "node:test";
import assert from "node:assert/strict";
import { hasScreenLine, touchesScreen } from "./check-pr-screen.js";

test("src/web 화면 코드를 바꾸면 대상이다", () => {
  assert.equal(touchesScreen(["src/web/app.ts"]), true);
  assert.equal(touchesScreen(["src/web/app.css", "README.md"]), true);
  assert.equal(touchesScreen(["src/web/decision-panel.tsx"]), true);
});

test("시험·CLAUDE.md만 바꾸거나 web 밖이면 대상이 아니다", () => {
  assert.equal(touchesScreen(["src/web/app.test.ts"]), false);
  assert.equal(touchesScreen(["src/web/decision-panel.test.tsx"]), false);
  assert.equal(touchesScreen(["src/web/CLAUDE.md"]), false);
  assert.equal(touchesScreen(["src/cli/serve.ts", "docs/x.md"]), false);
  assert.equal(touchesScreen([]), false);
});

test("내용이 있는 '화면 확인:' 줄만 통과한다", () => {
  assert.equal(hasScreenLine("화면 확인: 별도 포트에서 봄"), true);
  assert.equal(hasScreenLine("- [x] 화면 확인: 스크린샷으로 봄"), true);
  assert.equal(hasScreenLine("## 시험\n- 화면 확인：전각 쌍점\n"), true);
  assert.equal(hasScreenLine("- [ ] 화면 확인: 아직"), false);
  assert.equal(hasScreenLine("화면 확인:"), false);
  assert.equal(hasScreenLine("화면 확인:   \n다음 줄"), false);
  assert.equal(hasScreenLine("실측으로 화면 확인함"), false);
  assert.equal(hasScreenLine(""), false);
  assert.equal(hasScreenLine(undefined), false);
});
