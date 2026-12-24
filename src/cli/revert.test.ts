import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildIndexDetailed } from "../core/build-index.js";
import { findSegmentForUuid } from "../core/segment.js";
import { runReattach } from "./reattach.js";
import { runRevert } from "./revert.js";
import type {
  CommandEnvelope,
  RevertResult,
  SurgeryLogEntry,
} from "../core/types.js";

const fixturesDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "test",
  "fixtures",
);

/**
 * console.log/error를 캡처하고, `--json` 출력용 `write`는 `runReattach`/
 * `runRevert`의 두 번째 인자로 직접 주입한다 — 전역 `process.stdout.write`를
 * patch하지 않는다. 이 파일의 테스트들은 실제 파일 I/O로 `await`하는데,
 * 전역 patch가 그 경계를 넘어 살아있으면 Node v26 test runner 리포터가
 * 깨져 형제 테스트가 등록에서 사라진다(재현: 5개 중 2개만 등록됨).
 * `src/cli/envelope.ts`의 `printEnvelope` 코멘트 참고.
 */
function captureConsole(): {
  logs: string[];
  errors: string[];
  writes: string[];
  write: (chunk: string) => void;
  restore: () => void;
} {
  const logs: string[] = [];
  const errors: string[] = [];
  const writes: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  return {
    logs,
    errors,
    writes,
    write: (chunk) => writes.push(chunk),
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

async function withReattachedFixture(
  run: (dir: string, filePath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-revert-"));
  const filePath = path.join(dir, "session.jsonl");
  copyFileSync(path.join(fixturesDir, "compact-split.anon.jsonl"), filePath);

  const cap = captureConsole();
  try {
    await runReattach(
      [
        filePath,
        "--uuid",
        "00000000-0000-4000-8000-000000000003",
        "--parent",
        "00000000-0000-4000-8000-000000000002",
        "--reason",
        "테스트: 끊긴 지점 연결",
        "--commit",
      ],
      cap.write,
    );
  } finally {
    cap.restore();
  }

  try {
    await run(dir, filePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("runRevert: dry-run은 파일을 건드리지 않는다", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    const afterReattach = readFileSync(filePath, "utf8");

    const cap = captureConsole();
    let exitCode: number;
    try {
      exitCode = await runRevert([filePath, "--last"], cap.write);
    } finally {
      cap.restore();
    }

    assert.equal(exitCode, 0);
    assert.equal(readFileSync(filePath, "utf8"), afterReattach);
    assert.ok(cap.logs.some((l) => l.includes("dry-run")));
  });
});

test("runRevert --commit --last: reattach를 정확히 되돌려 원본과 같아진다", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    const original = readFileSync(
      path.join(fixturesDir, "compact-split.anon.jsonl"),
      "utf8",
    );

    const cap = captureConsole();
    let exitCode: number;
    try {
      exitCode = await runRevert([filePath, "--last", "--commit"], cap.write);
    } finally {
      cap.restore();
    }

    assert.equal(exitCode, 0);
    assert.equal(readFileSync(filePath, "utf8"), original);
    assert.ok(cap.logs.some((l) => l.includes("되돌렸습니다")));

    const surgeryLog = readFileSync(`${filePath}.surgery.log`, "utf8")
      .trimEnd()
      .split("\n");
    assert.equal(surgeryLog.length, 2);
    const lastEntry = JSON.parse(surgeryLog[1]!) as { kind: string };
    assert.equal(lastEntry.kind, "revert");
  });
});

test("runRevert --json --commit: 봉투에 RevertResult가 담긴다", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    const cap = captureConsole();
    let exitCode: number;
    try {
      exitCode = await runRevert(
        [filePath, "--last", "--commit", "--json"],
        cap.write,
      );
    } finally {
      cap.restore();
    }

    assert.equal(exitCode, 0);
    assert.equal(cap.writes.length, 1);
    const envelope = JSON.parse(
      cap.writes[0]!,
    ) as CommandEnvelope<RevertResult>;
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, "revert");
    assert.equal(envelope.result?.committed, true);
    assert.ok(envelope.result?.preRevertBackupPath);
    assert.ok(existsSync(envelope.result?.preRevertBackupPath ?? ""));
  });
});

test("runRevert: --last와 --to 동시 지정은 종료 코드 2", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    const cap = captureConsole();
    let exitCode: number;
    try {
      exitCode = await runRevert(
        [filePath, "--last", "--to", "2026-01-01T00:00:00.000Z"],
        cap.write,
      );
    } finally {
      cap.restore();
    }
    assert.equal(exitCode, 2);
  });
});

test("runRevert: 수술 이력이 없으면 종료 코드 2", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sessgraph-revert-none-"));
  const filePath = path.join(dir, "session.jsonl");
  copyFileSync(path.join(fixturesDir, "minimal-chain.anon.jsonl"), filePath);

  const cap = captureConsole();
  let exitCode: number;
  try {
    exitCode = await runRevert([filePath, "--last"], cap.write);
  } finally {
    cap.restore();
  }
  assert.equal(exitCode, 2);
  rmSync(dir, { recursive: true, force: true });
});

const U = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function revert(
  ...argv: string[]
): Promise<{ code: number; envelope: CommandEnvelope<RevertResult> }> {
  const writes: string[] = [];
  const code = await runRevert([...argv, "--json"], (c) => writes.push(c));
  return {
    code,
    envelope: JSON.parse(writes[0]!) as CommandEnvelope<RevertResult>,
  };
}

async function reattach(filePath: string, uuid: string, parent: string) {
  const code = await runReattach(
    [
      filePath,
      "--uuid",
      uuid,
      "--parent",
      parent,
      "--reason",
      "시험",
      "--commit",
      "--json",
    ],
    () => {},
  );
  assert.equal(code, 0);
}

function readLog(filePath: string): SurgeryLogEntry[] {
  return readFileSync(`${filePath}.surgery.log`, "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as SurgeryLogEntry);
}

function writeLog(filePath: string, log: readonly object[]): void {
  writeFileSync(
    `${filePath}.surgery.log`,
    log.map((e) => `${JSON.stringify(e)}\n`).join(""),
  );
}

/** 거부했을 때 세션 파일·로그·백업이 모두 그대로인지 확인한다. */
async function assertRefused(
  dir: string,
  filePath: string,
  errorCode: string,
  mode: readonly string[] = ["--last"],
): Promise<void> {
  const snapshot = () =>
    readdirSync(dir)
      .sort()
      .map((f) => [f, readFileSync(path.join(dir, f), "utf8")]);
  const before = snapshot();
  const { code, envelope } = await revert(filePath, ...mode, "--commit");
  assert.equal(code, 2);
  assert.equal(envelope.error?.code, errorCode);
  assert.deepEqual(snapshot(), before);
}

const original = readFileSync(
  path.join(fixturesDir, "compact-split.anon.jsonl"),
  "utf8",
);

for (const newline of ["\n", ""]) {
  test(`runRevert --commit: 수술 뒤 덧붙은 기록을 그대로 남긴다 (끝 줄바꿈 ${newline ? "있음" : "없음"})`, async () => {
    await withReattachedFixture(async (_dir, filePath) => {
      const later = `{"uuid":"${U(99)}","parentUuid":"${U(3)}","type":"user","timestamp":"2999-01-01T00:00:00.000Z"}${newline}`;
      appendFileSync(filePath, later);

      const dry = await revert(filePath, "--last");
      assert.equal(dry.envelope.result?.plan.laterRecordCount, 1);

      const { code, envelope } = await revert(filePath, "--last", "--commit");
      assert.equal(code, 0);
      assert.equal(envelope.result?.plan.laterRecordCount, 1);
      assert.equal(readFileSync(filePath, "utf8"), original + later);
    });
  });
}

test("runRevert --to: 여러 줄을 한 번에 되돌리고 백업·로그는 하나씩만 더한다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    await reattach(filePath, U(3), U(1)); // 같은 줄을 두 번 수술
    const files = readdirSync(dir).length;
    const { code, envelope } = await revert(
      filePath,
      "--to",
      "2000-01-01T00:00:00.000Z",
      "--commit",
    );
    assert.equal(code, 0);
    assert.deepEqual(envelope.result?.plan.restores, [
      { uuid: U(3), from: U(1), to: null },
    ]);
    assert.equal(readFileSync(filePath, "utf8"), original);
    assert.equal(readdirSync(dir).length, files + 1);
    // verify가 읽는 길이와 같은 답이어야 한다
    const { index, nodes } = buildIndexDetailed(filePath);
    assert.equal(
      envelope.result?.plan.expectedChainLength,
      findSegmentForUuid(index, nodes, U(3)).nodeCount,
    );
    assert.equal(readLog(filePath).length, 3);
  });
});

test("runRevert --last: 앞선 수술은 그대로 둔다", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    const afterFirst = readFileSync(filePath, "utf8");
    await reattach(filePath, U(3), U(1));
    assert.equal((await revert(filePath, "--last", "--commit")).code, 0);
    assert.equal(readFileSync(filePath, "utf8"), afterFirst);
  });
});

test("runRevert: 이미 되돌린 수술은 다시 되돌리지 않는다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    assert.equal((await revert(filePath, "--last", "--commit")).code, 0);
    await assertRefused(dir, filePath, "NOT_REATTACHABLE");
    await assertRefused(dir, filePath, "NOT_REATTACHABLE", [
      "--to",
      "2000-01-01T00:00:00.000Z",
    ]);
  });
});

test("runRevert: 수술한 줄의 부모가 그 뒤 바뀌었으면 거부한다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    writeFileSync(filePath, original);
    await assertRefused(dir, filePath, "NOT_REATTACHABLE");
  });
});

test("runRevert: 수술한 줄이 없으면 거부한다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    const lines = readFileSync(filePath, "utf8").split("\n");
    writeFileSync(
      filePath,
      lines.filter((l) => !l.includes(`"uuid":"${U(3)}"`)).join("\n"),
    );
    await assertRefused(dir, filePath, "TARGET_NOT_FOUND");
  });
});

test("runRevert: 로그에 이전 부모가 없거나 수술 이력이 이어지지 않으면 거부한다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    const [entry] = readLog(filePath);
    const { previousParent, ...withoutPrevious } = entry!;
    assert.equal(previousParent, null);
    writeLog(filePath, [withoutPrevious]);
    await assertRefused(dir, filePath, "SCHEMA_DRIFT");

    writeLog(filePath, [
      { ...entry, newParent: U(1), timestamp: "2001-01-01T00:00:00.000Z" },
      entry!,
    ]);
    await assertRefused(dir, filePath, "SCHEMA_DRIFT", [
      "--to",
      "2000-01-01T00:00:00.000Z",
    ]);
  });
});

test("runRevert: 이전 부모가 파일에 없는 uuid여도 그 값으로 되돌린다", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    const [entry] = readLog(filePath);
    writeLog(filePath, [{ ...entry, previousParent: U(77) }]);
    assert.equal((await revert(filePath, "--last", "--commit")).code, 0);
    assert.ok(
      readFileSync(filePath, "utf8").includes(`"parentUuid":"${U(77)}"`),
    );
  });
});

/** 파일에서 `uuid` 줄의 부모를 바꾼다(다른 도구가 고친 상황). */
function setParent(filePath: string, uuid: string, parent: string): void {
  const lines = readFileSync(filePath, "utf8").split("\n");
  writeFileSync(
    filePath,
    lines
      .map((l) =>
        l.includes(`"uuid":"${uuid}"`)
          ? JSON.stringify({ ...JSON.parse(l), parentUuid: parent })
          : l,
      )
      .join("\n"),
  );
}

test("runRevert: 되돌린 결과에 순환이 생기면 멈추지 않고 거부한다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    await reattach(filePath, U(3), U(1)); // 이전 부모는 2번
    setParent(filePath, U(2), U(3));
    await assertRefused(dir, filePath, "CYCLE_DETECTED");
  });
});

const boundary = original
  .split("\n")
  .find((l) => l.includes(`"uuid":"${U(3)}"`))!;

test("runRevert: 같은 경계가 두 줄이어도 수술한 줄이 하나면 되돌린다", async () => {
  await withReattachedFixture(async (_dir, filePath) => {
    appendFileSync(filePath, `${boundary}\n`);
    assert.equal((await revert(filePath, "--last", "--commit")).code, 0);
    assert.equal(readFileSync(filePath, "utf8"), `${original}${boundary}\n`);
  });
});

test("runRevert: 수술한 줄을 하나로 정할 수 없으면 거부한다", async () => {
  const withParent = (n: number) =>
    `${boundary.replace('"parentUuid":null', `"parentUuid":"${U(n)}"`)}\n`;
  for (const extra of [`${withParent(2)}${boundary}\n`, withParent(1)]) {
    await withReattachedFixture(async (dir, filePath) => {
      appendFileSync(filePath, extra);
      await assertRefused(dir, filePath, "AMBIGUOUS_DUPLICATE");
    });
  }
});

test("runRevert: 쓴 파일의 크기가 계획과 다르면 적용하지 않는다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    // 대상 줄의 잘못된 UTF-8은 문자열로 읽었다 쓰면 다른 바이트가 된다
    const text = readFileSync(filePath);
    const at = text.indexOf('"system"', text.indexOf(`"uuid":"${U(3)}"`)) + 1;
    text[at] = 0xff;
    writeFileSync(filePath, text);
    const names = readdirSync(dir).sort();
    const { code, envelope } = await revert(filePath, "--last", "--commit");
    assert.equal(code, 2);
    assert.match(envelope.error!.message, /계획과 달라/);
    assert.deepEqual(readFileSync(filePath), text);
    assert.deepEqual(readdirSync(dir).sort(), names);
  });
});

test("runRevert: 되돌리는 동안 줄이 덧붙으면 적용하지 않고 그 줄을 남긴다", async () => {
  await withReattachedFixture(async (dir, filePath) => {
    const names = readdirSync(dir).sort();
    const running = revert(filePath, "--last", "--commit");
    appendFileSync(filePath, '{"type":"mode"}\n'); // 첫 쓰기를 기다리는 사이
    const after = readFileSync(filePath, "utf8");
    const { code, envelope } = await running;
    assert.equal(code, 2);
    assert.match(envelope.error!.message, /파일이 바뀌었습니다/);
    assert.equal(readFileSync(filePath, "utf8"), after);
    assert.deepEqual(readdirSync(dir).sort(), names);
  });
});
