import {
  NodeId,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  countConsecutiveZeroProgressBounces,
  isArmedLimitRecoveryForSelection,
  isUsageLimitCircuitBroken,
  runMadeMeaningfulProgress,
} from "./usageLimitRecoveryPolicy.ts";

const startedAt = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const completedAt = DateTime.add(startedAt, { seconds: 1 });
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
const run = (id: string, fields?: Partial<OrchestrationV2Run>) =>
  ({
    id: RunId.make(id),
    rootNodeId: NodeId.make(`node:${id}`),
    providerInstanceId: selection.instanceId,
    modelSelection: selection,
    status: "failed",
    startedAt,
    completedAt,
    ...fields,
  }) as OrchestrationV2Run;
const noProgress = { turnItems: [], messages: [], providerTurns: [] };

it("counts only the trailing zero-progress continuations, and stops at cycles", () => {
  const original = run("original");
  const first = run("first", { usageLimitContinuationOfRunId: original.id });
  const second = run("second", { usageLimitContinuationOfRunId: first.id });
  const third = run("third", { usageLimitContinuationOfRunId: second.id });
  const runs = [original, first, second, third];
  const count = (current: OrchestrationV2Run, history = runs) =>
    countConsecutiveZeroProgressBounces({ ...noProgress, run: current, runs: history });
  expect(runs.map((current) => count(current))).toEqual([0, 1, 2, 3]);
  expect(runs.map((current) => isUsageLimitCircuitBroken(count(current)))).toEqual([
    false,
    false,
    false,
    true,
  ]);
  const progressed = { ...second, completedAt: DateTime.add(startedAt, { minutes: 1 }) };
  expect(count(progressed)).toBe(0);
  expect(count(third, [original, first, progressed])).toBe(1);
  expect(count({ ...first, usageLimitContinuationOfRunId: first.id })).toBe(1);
});

it("follows restart ancestry without counting a restart twice or treating an unstarted link as a bounce", () => {
  const original = run("original");
  const continued = run("continued", { usageLimitContinuationOfRunId: original.id });
  const skipped = run("skipped", { startedAt: null, restartContinuationOfRunId: continued.id });
  const restarted = run("restarted", { restartContinuationOfRunId: skipped.id });
  const count = (ancestor: OrchestrationV2Run) =>
    countConsecutiveZeroProgressBounces({
      ...noProgress,
      run: restarted,
      runs: [original, ancestor, skipped, restarted],
    });
  expect(count(continued)).toBe(1);
  expect(count({ ...continued, startedAt: null })).toBe(0);
  expect(count({ ...continued, completedAt: DateTime.add(startedAt, { minutes: 1 }) })).toBe(0);
});

it("recognizes model output and provider work, not errors, user prompts or notifications", () => {
  const current = run("current");
  const item = (type: OrchestrationV2TurnItem["type"], runId = current.id) =>
    ({ type, runId }) as OrchestrationV2TurnItem;
  const progress = (input: Partial<Parameters<typeof runMadeMeaningfulProgress>[0]>) =>
    runMadeMeaningfulProgress({ ...noProgress, run: current, ...input });
  expect(
    progress({
      turnItems: [
        item("user_message"),
        item("error"),
        item("notification"),
        item("assistant_message", RunId.make("other")),
      ],
    }),
  ).toBe(false);
  expect(progress({ turnItems: [item("command_execution")] })).toBe(true);
  expect(progress({ turnItems: [item("dynamic_tool")] })).toBe(true);
  expect(
    progress({
      messages: [
        { role: "assistant", runId: current.id } as Parameters<
          typeof runMadeMeaningfulProgress
        >[0]["messages"][number],
      ],
    }),
  ).toBe(true);
  expect(
    progress({
      providerTurns: [
        { status: "completed", nodeId: current.rootNodeId } as Parameters<
          typeof runMadeMeaningfulProgress
        >[0]["providerTurns"][number],
      ],
    }),
  ).toBe(true);
  expect(
    progress({
      run: {
        ...current,
        workStartedAt: completedAt,
        completedAt: DateTime.add(startedAt, { minutes: 1 }),
      },
    }),
  ).toBe(false);
});

it("holds an armed recovery for the same failed run, instance and model even after reset", () => {
  const limitedRun = run("limited");
  const input = {
    limitRecovery: {
      runId: limitedRun.id,
      resetAt: DateTime.formatIso(completedAt),
      autoResume: true,
    },
    limitedRun,
    targetSelection: selection,
    threadSelection: selection,
  };
  expect(isArmedLimitRecoveryForSelection(input)).toBe(true);
  expect(
    isArmedLimitRecoveryForSelection({
      ...input,
      targetSelection: { ...selection, model: "other" },
    }),
  ).toBe(false);
  expect(isArmedLimitRecoveryForSelection({ ...input, limitedRun: run("other") })).toBe(false);
  expect(
    isArmedLimitRecoveryForSelection({
      ...input,
      limitRecovery: { ...input.limitRecovery, resetAt: "invalid" },
    }),
  ).toBe(false);
});
