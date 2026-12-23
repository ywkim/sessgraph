/**
 * 결정 버튼 영역. 서버가 넘긴 질문을 띄우고, 누르면 `/api/decision`으로 답을 남긴다.
 * 질문이 없으면 아무것도 그리지 않는다. 이 영역의 DOM은 Preact만 만진다 (ADR-0010).
 */
import { render } from "preact";

export interface DecisionOptionView {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

export interface DecisionViewData {
  readonly id: string;
  readonly rev: string;
  readonly title: string;
  readonly body?: string;
  readonly options: readonly DecisionOptionView[];
  readonly answer: { readonly value: string; readonly at: string } | null;
}

export interface DecisionPanelProps {
  readonly decisions: readonly DecisionViewData[];
  readonly error: string | null;
  readonly onChoose: (id: string, rev: string, value: string) => void;
}

export function DecisionPanel(props: DecisionPanelProps) {
  if (props.decisions.length === 0 && props.error === null) return null;
  return (
    <section class="decision-panel" aria-label="결정">
      {props.error !== null && <p class="decision-error">{props.error}</p>}
      {props.decisions.map((d) => (
        <div class="decision" key={d.id}>
          <h2>{d.title}</h2>
          {d.body !== undefined && <p class="muted">{d.body}</p>}
          <div class="decision-options">
            {d.options.map((o) => (
              <button
                type="button"
                key={o.value}
                aria-pressed={d.answer?.value === o.value}
                onClick={() => props.onChoose(d.id, d.rev, o.value)}
              >
                <b>{o.label}</b>
                {o.detail !== undefined && <small>{o.detail}</small>}
              </button>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

/** 열어 둔 화면이 질문 파일을 다시 읽는 간격 */
export const DECISION_POLL_MS = 45_000;

/**
 * 주기 읽기 한 번. 탭이 가려져 있거나 앞선 읽기가 끝나지 않았으면 건너뛴다.
 * 건너뛴 경우 `false`, 읽었으면 `true`.
 */
export function guardedPoll(
  load: () => Promise<void>,
  visible: () => boolean,
): () => Promise<boolean> {
  let busy = false;
  return async () => {
    if (busy || !visible()) return false;
    busy = true;
    try {
      await load();
    } finally {
      busy = false;
    }
    return true;
  };
}

export function mountDecisionPanel(root: HTMLElement): void {
  let decisions: readonly DecisionViewData[] = [];
  let error: string | null = null;
  const draw = () =>
    render(
      <DecisionPanel
        decisions={decisions}
        error={error}
        onChoose={(id, rev, value) => void choose(id, rev, value)}
      />,
      root,
    );
  async function load(): Promise<void> {
    try {
      const res = await fetch("/api/decisions");
      const body = (await res.json()) as {
        decisions?: DecisionViewData[];
        error?: string;
      };
      decisions = body.decisions ?? [];
      error = res.ok
        ? null
        : (body.error ?? `결정을 읽지 못했습니다 (${res.status})`);
    } catch {
      error = "결정을 읽지 못했습니다";
    }
    draw();
  }
  /** 실패해도 질문 목록을 다시 읽는다. 이미 내려간 질문의 버튼이 남지 않게 한다 */
  async function failed(message: string): Promise<void> {
    await load();
    if (error === null) {
      error = message;
      draw();
    }
  }
  async function choose(id: string, rev: string, value: string): Promise<void> {
    try {
      const q = new URLSearchParams({ id, rev, value });
      const res = await fetch(`/api/decision?${q.toString()}`);
      if (!res.ok) {
        const body = (await res.json()) as { error?: string };
        await failed(body.error ?? `기록하지 못했습니다 (${res.status})`);
        return;
      }
    } catch {
      await failed("기록하지 못했습니다");
      return;
    }
    await load();
  }
  void load();
  const isVisible = () => document.visibilityState === "visible";
  const poll = guardedPoll(load, isVisible);
  setInterval(() => void poll(), DECISION_POLL_MS);
  document.addEventListener("visibilitychange", () => void poll());
}
