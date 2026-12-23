import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

/**
 * 화면에 띄우는 결정 질문과 그 답 (docs/spec/20261221-1200-decision-buttons.spec.md).
 *
 * 질문은 캐시 디렉터리의 `decisions.json`에 사람이나 에이전트가 손으로 적는다.
 * 서버는 그 파일을 요청마다 읽어 화면에 넘기고, 화면에서 누른 답을
 * `decisions.jsonl`에 한 줄씩 덧붙인다. 세션 파일은 건드리지 않는다.
 */
export interface DecisionOption {
  readonly value: string;
  readonly label: string;
  readonly detail: string;
}

export interface DecisionQuestion {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly options: readonly DecisionOption[];
}

export interface DecisionView extends DecisionQuestion {
  /** 질문 내용(제목·설명·보기)의 지문. 답 줄이 이 값을 함께 남기고, 같은 값의 답만 `answer`로 보인다 */
  readonly rev: string;
  /** 이 질문 내용에 대해 가장 나중에 누른 답. 없으면 null */
  readonly answer: { readonly value: string; readonly at: string } | null;
}

export const DECISIONS_FILE = "decisions.json";
export const DECISION_ANSWERS_FILE = "decisions.jsonl";
export const DECISION_HANDLED_FILE = "decisions-handled.jsonl";

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** 제목이 질문 id(`f1` 같은 식별자)로 시작하면 읽는 사람이 무엇인지 알 수 없다 */
function startsWithId(title: string, id: string): boolean {
  const t = title.trim().toLowerCase();
  const i = id.toLowerCase();
  return t === i || (t.startsWith(i) && !/[a-z0-9_-]/.test(t[i.length]!));
}

/** 질문 내용의 지문. 같은 id로 질문을 바꿔 올리면 값이 달라져 옛 답이 새 질문에 붙지 않는다 */
export function revisionOf(q: DecisionQuestion): string {
  const canonical = JSON.stringify([
    q.title,
    q.body,
    q.options.map((o) => [o.value, o.label, o.detail]),
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

/** 질문 파일을 읽는다. 없으면 빈 목록, 형식이 틀리면 오류 문구를 낸다 */
export function readQuestions(
  dir: string,
): { ok: true; questions: DecisionQuestion[] } | { ok: false; error: string } {
  let text: string;
  try {
    text = readFileSync(path.join(dir, DECISIONS_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, questions: [] };
    }
    return {
      ok: false,
      error: `결정 파일을 읽지 못했습니다: ${(err as Error).message}`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "결정 파일이 JSON이 아닙니다" };
  }
  if (!Array.isArray(raw))
    return { ok: false, error: "결정 파일은 배열이어야 합니다" };
  const questions: DecisionQuestion[] = [];
  for (const q of raw as unknown[]) {
    const o = q as Record<string, unknown>;
    if (
      typeof o?.id !== "string" ||
      !ID.test(o.id) ||
      typeof o.title !== "string" ||
      (o.body !== undefined && typeof o.body !== "string") ||
      !Array.isArray(o.options) ||
      o.options.length === 0
    ) {
      return { ok: false, error: "결정 질문 형식이 틀렸습니다" };
    }
    // 읽는 사람이 맥락 없이 정할 수 있어야 한다. 형식만 가리며, 글이 이해되는지는 못 가린다
    if (typeof o.body !== "string" || o.body.trim() === "") {
      return {
        ok: false,
        error: `결정 질문 ${o.id}의 설명(body)이 비었습니다`,
      };
    }
    if (o.title.trim() === "" || startsWithId(o.title, o.id)) {
      return {
        ok: false,
        error: `결정 질문 ${o.id}의 제목이 비었거나 질문 id로 시작합니다`,
      };
    }
    const options: DecisionOption[] = [];
    for (const p of o.options as unknown[]) {
      const v = p as Record<string, unknown>;
      if (typeof v?.value !== "string" || !ID.test(v.value)) {
        return {
          ok: false,
          error: `결정 질문 ${o.id}의 보기 value 형식이 틀렸습니다`,
        };
      }
      if (typeof v.label !== "string" || v.label.trim() === "") {
        return {
          ok: false,
          error: `결정 질문 ${o.id}의 보기 ${v.value}의 label이 비었습니다`,
        };
      }
      if (typeof v.detail !== "string" || v.detail.trim() === "") {
        return {
          ok: false,
          error: `결정 질문 ${o.id}의 보기 ${v.value}의 설명(detail)이 비었습니다`,
        };
      }
      options.push({
        value: v.value,
        label: v.label,
        detail: v.detail,
      });
    }
    if (new Set(options.map((x) => x.value)).size !== options.length) {
      return { ok: false, error: "결정 보기의 value가 겹칩니다" };
    }
    if (questions.some((x) => x.id === o.id)) {
      return { ok: false, error: "결정 질문의 id가 겹칩니다" };
    }
    questions.push({
      id: o.id,
      title: o.title,
      body: o.body,
      options,
    });
  }
  return { ok: true, questions };
}

/** 답 기록에서 (id, rev)마다 가장 나중 답을 고른다. 읽을 수 없는 줄은 건너뛴다 */
export function readAnswers(
  dir: string,
): Map<string, { value: string; at: string }> {
  const latest = new Map<string, { value: string; at: string }>();
  let text = "";
  try {
    text = readFileSync(path.join(dir, DECISION_ANSWERS_FILE), "utf8");
  } catch {
    return latest;
  }
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof o.id === "string" &&
        typeof o.rev === "string" &&
        typeof o.value === "string" &&
        typeof o.at === "string"
      ) {
        latest.set(`${o.id}\n${o.rev}`, { value: o.value, at: o.at });
      }
    } catch {
      // 잘린 줄은 세지 않는다
    }
  }
  return latest;
}

export function decisionViews(
  dir: string,
): { ok: true; decisions: DecisionView[] } | { ok: false; error: string } {
  const q = readQuestions(dir);
  if (!q.ok) return q;
  const answers = readAnswers(dir);
  return {
    ok: true,
    decisions: q.questions.map((x) => {
      const rev = revisionOf(x);
      return { ...x, rev, answer: answers.get(`${x.id}\n${rev}`) ?? null };
    }),
  };
}

/** 지금 떠 있는 질문·보기이고 화면이 본 질문 내용(`rev`)과 같을 때만 한 줄을 덧붙인다 */
export function recordDecision(
  dir: string,
  id: string,
  value: string,
  rev: string,
):
  | { ok: true; at: string }
  | { ok: false; status: 400 | 404 | 409 | 500; error: string } {
  const q = readQuestions(dir);
  if (!q.ok) return { ok: false, status: 500, error: q.error };
  const question = q.questions.find((x) => x.id === id);
  if (question === undefined) {
    return { ok: false, status: 404, error: "떠 있는 결정이 아닙니다" };
  }
  const current = revisionOf(question);
  if (rev !== current) {
    return {
      ok: false,
      status: 409,
      error: "질문이 바뀌었습니다. 화면을 새로 고치세요",
    };
  }
  if (!question.options.some((o) => o.value === value)) {
    return { ok: false, status: 400, error: "그 결정의 보기가 아닙니다" };
  }
  const at = new Date().toISOString();
  const file = path.join(dir, DECISION_ANSWERS_FILE);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(
      file,
      JSON.stringify({ at, id, rev: current, value }) + "\n",
      {
        mode: 0o600,
      },
    );
    chmodSync(file, 0o600);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: `답을 남기지 못했습니다: ${(err as Error).message}`,
    };
  }
  return { ok: true, at };
}

/**
 * 답을 처리한 질문을 질문 파일에서 내리고, 내린 시각을 처리 기록에 한 줄 덧붙인다.
 * 처리 기록에는 그 질문 내용(`rev`)에 대한 답과 답한 시각이 함께 남아 "답 → 처리" 지연을 잴 수 있다.
 * 답이 없는 질문을 내려도 기록한다(`value`·`answeredAt`이 null).
 * 기록을 먼저 덧붙이고 질문을 내린다. 기록에 실패하면 질문은 그대로 둔다.
 */
export function resolveDecision(
  dir: string,
  id: string,
  now: Date = new Date(),
):
  | { ok: true; at: string; value: string | null; answeredAt: string | null }
  | { ok: false; error: string } {
  const q = readQuestions(dir);
  if (!q.ok) return q;
  const question = q.questions.find((x) => x.id === id);
  if (question === undefined) {
    return { ok: false, error: "떠 있는 결정이 아닙니다" };
  }
  const rev = revisionOf(question);
  // 답 파일을 못 읽는 것(고장)과 답이 없는 것(정상)을 값으로 가를 수 없으므로,
  // 파일이 없는 경우가 아닌 읽기 오류는 기록 없이 멈춘다
  try {
    readFileSync(path.join(dir, DECISION_ANSWERS_FILE));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        error: `답 파일을 읽지 못했습니다: ${(err as Error).message}`,
      };
    }
  }
  const answer = readAnswers(dir).get(`${id}\n${rev}`) ?? null;
  const at = now.toISOString();
  const handled = path.join(dir, DECISION_HANDLED_FILE);
  const file = path.join(dir, DECISIONS_FILE);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(
      handled,
      JSON.stringify({
        at,
        id,
        rev,
        value: answer?.value ?? null,
        answeredAt: answer?.at ?? null,
      }) + "\n",
      { mode: 0o600 },
    );
    chmodSync(handled, 0o600);
  } catch (err) {
    return {
      ok: false,
      error: `처리 기록을 남기지 못했습니다: ${(err as Error).message}`,
    };
  }
  try {
    // 질문 파일은 사람이 손으로 쓰므로 읽은 그대로 두고 그 질문만 뺀다
    const all = JSON.parse(readFileSync(file, "utf8")) as { id?: string }[];
    const rest = all.filter((x) => x.id !== id);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(rest, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    return {
      ok: false,
      error: `처리 기록은 남았지만 질문을 내리지 못했습니다(다시 실행하면 처리 줄이 하나 더 붙습니다): ${(err as Error).message}`,
    };
  }
  return {
    ok: true,
    at,
    value: answer?.value ?? null,
    answeredAt: answer?.at ?? null,
  };
}
