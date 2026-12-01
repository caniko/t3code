import type {
  ModelSelection,
  OrchestrationV2ConversationMessage,
  OrchestrationV2LimitRecovery,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MAX_CONSECUTIVE_ZERO_PROGRESS_BOUNCES = 3;
const MEANINGFUL_PROGRESS_MIN_DURATION_MS = 60_000;
export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

const progressItemTypes = new Set<OrchestrationV2TurnItem["type"]>([
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "user_input_request",
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "approval_request",
  "subagent",
  "dynamic_tool",
]);

interface RunProgress {
  readonly run: OrchestrationV2Run;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}

export function runMadeMeaningfulProgress({
  run,
  turnItems,
  messages,
  providerTurns,
}: RunProgress): boolean {
  const start = run.workStartedAt ?? run.startedAt;
  return (
    (start != null &&
      run.completedAt != null &&
      DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(start) >=
        MEANINGFUL_PROGRESS_MIN_DURATION_MS) ||
    providerTurns.some((turn) => turn.nodeId === run.rootNodeId && turn.status === "completed") ||
    messages.some((message) => message.runId === run.id && message.role === "assistant") ||
    turnItems.some((item) => item.runId === run.id && progressItemTypes.has(item.type))
  );
}

export function* usageLimitRecoveryAncestry(
  failedRun: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const visited = new Set<OrchestrationV2Run["id"]>();
  let run: OrchestrationV2Run | undefined = failedRun;
  let isRestartAncestor = false;
  while (run !== undefined && !visited.has(run.id)) {
    visited.add(run.id);
    const checksProgress = !isRestartAncestor || run.startedAt != null;
    const continuation = checksProgress ? run.usageLimitContinuationOfRunId : undefined;
    yield { run, checksProgress, bounce: continuation != null };
    if (continuation != null) {
      run = byId.get(continuation);
      isRestartAncestor = false;
    } else {
      run =
        run.restartContinuationOfRunId === undefined
          ? undefined
          : byId.get(run.restartContinuationOfRunId);
      isRestartAncestor = true;
    }
  }
}

export function countConsecutiveZeroProgressBounces(
  input: RunProgress & { readonly runs: ReadonlyArray<OrchestrationV2Run> },
): number {
  let bounces = 0;
  for (const { run, checksProgress, bounce } of usageLimitRecoveryAncestry(input.run, input.runs)) {
    if (checksProgress && runMadeMeaningfulProgress({ ...input, run })) break;
    if (bounce) bounces += 1;
  }
  return bounces;
}

export function isUsageLimitCircuitBroken(bounces: number): boolean {
  return bounces >= MAX_CONSECUTIVE_ZERO_PROGRESS_BOUNCES;
}

export function spentFleetixPoolContinuation(
  failureCode: string | null | undefined,
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  if (failureCode !== "FLEETIX_POOL_QUOTA") return false;
  for (const step of usageLimitRecoveryAncestry(run, runs)) {
    if (step.bounce) return true;
  }
  return false;
}

export function isArmedLimitRecoveryForSelection(input: {
  readonly limitRecovery: OrchestrationV2LimitRecovery | null | undefined;
  readonly limitedRun: OrchestrationV2Run | null | undefined;
  readonly targetSelection: ModelSelection;
  readonly threadSelection: ModelSelection;
}): boolean {
  const { limitRecovery, limitedRun, targetSelection, threadSelection } = input;
  return (
    limitRecovery?.autoResume === true &&
    Number.isFinite(Date.parse(limitRecovery.resetAt)) &&
    limitedRun?.status === "failed" &&
    limitedRun.id === limitRecovery.runId &&
    limitedRun.providerInstanceId === targetSelection.instanceId &&
    (limitedRun.modelSelection?.model ?? threadSelection.model) === targetSelection.model
  );
}
