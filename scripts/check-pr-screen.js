#!/usr/bin/env node

/**
 * `src/web/`의 화면 코드를 바꾸는 PR은 본문에 "화면 확인: <찍어 본 것>" 줄이 있어야 한다.
 * 화면은 시험이 덮지 못해서, 실제로 열어 본 사람이 본문에 적는 것으로 대신한다.
 * 이 검사는 그 줄이 있는지 글자만 본다. 정말 찍어 봤는지는 가리지 못한다.
 * 시험 파일과 CLAUDE.md만 바꾸는 PR은 대상이 아니다. push 빌드는 PR 검사가 이미 봤으므로 건너뛴다.
 */

import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const WEB_PREFIX = "src/web/";
const NOT_SCREEN = /(\.test\.tsx?$|(^|\/)CLAUDE\.md$)/;
const SCREEN_LINE =
  /^[ \t]*(?:[-*][ \t]+)?(?:\[[xX]\][ \t]+)?화면 확인[ \t]*[:：][ \t]*\S/m;

/** 바뀐 파일 중 화면 코드가 있는가 */
export function touchesScreen(files) {
  return files.some((f) => f.startsWith(WEB_PREFIX) && !NOT_SCREEN.test(f));
}

/** 본문에 내용이 있는 "화면 확인:" 줄이 있는가 */
export function hasScreenLine(body) {
  return SCREEN_LINE.test(body ?? "");
}

function main() {
  const baseRef = process.env.GITHUB_BASE_REF;
  if (!baseRef) {
    console.log("✓ PR 검사가 아니므로 건너뜁니다.");
    return 0;
  }
  const repoRoot = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const files = execFileSync(
    "git",
    ["diff", "--name-only", `origin/${baseRef}...HEAD`],
    { cwd: repoRoot, encoding: "utf-8" },
  )
    .split("\n")
    .filter(Boolean);
  if (!touchesScreen(files)) {
    console.log("✓ 화면 코드를 바꾸지 않았습니다.");
    return 0;
  }
  if (hasScreenLine(process.env.PR_BODY)) {
    console.log("✓ 본문에 '화면 확인:' 줄이 있습니다.");
    return 0;
  }
  console.error(
    "✗ src/web/ 화면 코드를 바꿨는데 PR 본문에 '화면 확인: <찍어 본 것>' 줄이 없습니다.\n" +
      "  화면을 실제로 열어 확인한 내용을 한 줄로 적으세요(예: '화면 확인: 별도 포트에서 열어 스크린샷으로 봄').",
  );
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
