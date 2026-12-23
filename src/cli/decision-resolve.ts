import { parseArgs } from "node:util";

import { resolveDecision } from "./decisions.js";
import { defaultCacheDir } from "./serve.js";

/**
 * `decision-resolve <id>` — 답을 처리한 결정 질문을 화면에서 내리고 처리 시각을 남긴다
 * (docs/spec/20261221-1200-decision-buttons.spec.md "읽는 법").
 * 종료 코드: 0 성공, 2 도구 오류(인자·없는 질문·기록 실패).
 */
export function runDecisionResolve(
  argv: readonly string[],
  log: (line: string) => void = (line) => console.log(line),
  logError: (line: string) => void = (line) => console.error(line),
  now: Date = new Date(),
): number {
  let values: { "cache-dir"?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { "cache-dir": { type: "string" } },
    }));
  } catch (err) {
    logError(`인자 파싱 실패: ${(err as Error).message}`);
    return 2;
  }
  if (positionals.length !== 1) {
    logError("처리한 결정 질문의 id 하나가 필요합니다");
    return 2;
  }
  const id = positionals[0]!;
  const r = resolveDecision(values["cache-dir"] ?? defaultCacheDir(), id, now);
  if (!r.ok) {
    logError(r.error);
    return 2;
  }
  if (r.answeredAt === null) {
    log(`처리 기록: ${id} 답 없이 내렸습니다 (${r.at})`);
  } else {
    const sec = Math.round(
      (Date.parse(r.at) - Date.parse(r.answeredAt)) / 1000,
    );
    log(
      `처리 기록: ${id} 답 ${r.value} (${r.answeredAt}) → 처리 ${r.at}, 지연 ${sec}초`,
    );
  }
  return 0;
}
