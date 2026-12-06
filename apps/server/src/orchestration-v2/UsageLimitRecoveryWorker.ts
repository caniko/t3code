import { CommandId, MessageId, type OrchestrationV2Command } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type ModelEligibility } from "../usage/cliproxyApi.ts";
import { parseFutureResetAt, UsageLimitModelEligibility } from "../usage/UsageLimitSources.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { AuthorizedMessageThread } from "./PaperclipDispatchPolicy.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { isUsageLimitCircuitBroken, MAX_OVERDUE_ARM_MS } from "./usageLimitRecoveryPolicy.ts";

export { MAX_OVERDUE_ARM_MS } from "./usageLimitRecoveryPolicy.ts";
const DEFAULT_BACKOFF_BASE_MS = 60_000;
const DEFAULT_BACKOFF_MAX_MS = 15 * 60_000;
const DEFAULT_WAKE_STAGGER_INTERVAL_MS = 20_000;

export class UsageLimitRecoveryConfig extends Context.Reference<{
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly wakeStaggerIntervalMs: number;
}>("t3/orchestration-v2/UsageLimitRecoveryConfig", {
  defaultValue: () => ({
    backoffBaseMs: DEFAULT_BACKOFF_BASE_MS,
    backoffMaxMs: DEFAULT_BACKOFF_MAX_MS,
    wakeStaggerIntervalMs: DEFAULT_WAKE_STAGGER_INTERVAL_MS,
  }),
}) {}

export type LimitRecoveryCommandCandidate = Omit<
  ProjectionStore.ProjectionLimitRecoveryCandidate,
  "providerInstanceId" | "driver" | "model" | "failureCode" | "consecutiveZeroProgressBounces"
> &
  Partial<
    Pick<
      ProjectionStore.ProjectionLimitRecoveryCandidate,
      "failureCode" | "consecutiveZeroProgressBounces"
    >
  >;

const runCompletedAtMs = (thread: LimitRecoveryCommandCandidate) =>
  DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);

const circuitBroken = (thread: LimitRecoveryCommandCandidate) =>
  isUsageLimitCircuitBroken(thread.consecutiveZeroProgressBounces ?? 0) ||
  thread.poolQuotaContinuation === true;

export function limitRecoveryCommand(
  thread: LimitRecoveryCommandCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  options?: { readonly backfilledResetAt?: string | null },
): Extract<OrchestrationV2Command, { type: "thread.metadata.update" | "message.dispatch" }> | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    (thread.failureCode === "FLEETIX_POOL_QUOTA" && thread.fleetixPoolQuotaRoute === undefined)
  )
    return null;
  const completedAtMs = runCompletedAtMs(thread);
  const recovery = thread.limitRecovery;
  const recoveryResetMs = Date.parse(recovery?.resetAt ?? "");
  if (
    recovery?.runId !== thread.latestRunId ||
    !Number.isFinite(recoveryResetMs) ||
    recoveryResetMs <= completedAtMs ||
    (thread.usageLimitResetAt != null && recoveryResetMs < Date.parse(thread.usageLimitResetAt))
  ) {
    const resetAt = thread.usageLimitResetAt ?? options?.backfilledResetAt ?? null;
    if (!resetAt) return null;
    const resetMs = Date.parse(resetAt);
    // A known window must end after the failure; an invented window must not revive an old run.
    if (
      !Number.isFinite(resetMs) ||
      resetMs <= completedAtMs ||
      nowMs - (thread.usageLimitResetAt != null ? resetMs : completedAtMs) > MAX_OVERDUE_ARM_MS
    )
      return null;
    const canAutoResume = autoResume && !circuitBroken(thread);
    if (!canAutoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${thread.id}:${thread.latestRunId}:${resetMs}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt,
        autoResume: canAutoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    recoveryResetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${thread.id}:${thread.latestRunId}:${recoveryResetMs}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const eligibility = yield* UsageLimitModelEligibility;
  const instances = Option.getOrUndefined(yield* Effect.serviceOption(ProviderInstanceRegistry));
  const config = yield* UsageLimitRecoveryConfig;
  const backoffAttempts = new Map<string, { attempt: number; retryAt: number }>();
  const poolStaggerNextAt = new Map<string, number>();
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    const runKey = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      `${thread.id}:${thread.latestRunId}`;
    const candidateKeys = new Set(candidates.map(runKey));
    // SQL doesn't return future armed recoveries. Retain their attempts until the next due sweep.
    for (const [key, { retryAt }] of backoffAttempts) {
      if (retryAt <= nowMs && !candidateKeys.has(key)) backoffAttempts.delete(key);
    }
    for (const [key, notBefore] of poolStaggerNextAt) {
      if (notBefore <= nowMs) poolStaggerNextAt.delete(key);
    }
    const poolBySelection = new Map<string, ModelEligibility | null>();
    const checkEligibility = Effect.fnUntraced(function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
    ) {
      if (thread.driver == null || thread.model == null) return null;
      const key = [
        thread.driver,
        thread.providerInstanceId,
        thread.model,
        thread.failureCode === "FLEETIX_POOL_QUOTA" ? (thread.fleetixPoolQuotaRoute ?? "-") : "",
      ]
        .map((part) => `${part.length}:${part}`)
        .join("");
      const cached = poolBySelection.get(key);
      if (cached !== undefined) return cached;
      const instance = yield* instances?.getInstance(thread.providerInstanceId) ?? Effect.undefined;
      const auth = (yield* instance?.snapshot.getSnapshot ?? Effect.undefined)?.auth;
      if (thread.driver === "antigravity" && auth?.endpoint == null) {
        const route = yield* (
          instance?.orchestrationAdapter.getFleetixPoolQuotaRoute?.() ?? Effect.undefined
        );
        if (
          route === undefined ||
          (thread.failureCode === "FLEETIX_POOL_QUOTA" && route !== thread.fleetixPoolQuotaRoute)
        ) {
          poolBySelection.set(key, null);
          return null;
        }
      }
      const pool = yield* eligibility.check({
        driver: thread.driver,
        providerInstanceId: thread.providerInstanceId,
        model: thread.model,
        endpoint: auth?.endpoint ?? null,
      });
      poolBySelection.set(key, pool);
      return pool;
    });
    const nextResetAt = (key: string, pool: ModelEligibility | null, minMs: number) => {
      const after = Math.max(nowMs, minMs);
      const reported =
        parseFutureResetAt(pool?.verified_next_reset_at, after) ??
        parseFutureResetAt(pool?.best_effort_next_reset_at, after);
      if (reported !== null) {
        const backoff = backoffAttempts.get(key);
        if (backoff) backoff.retryAt = Date.parse(reported);
        return reported;
      }
      const attempt = backoffAttempts.get(key)?.attempt ?? 0;
      const delay = Math.min(
        config.backoffBaseMs * 2 ** Math.min(attempt, 10),
        config.backoffMaxMs,
      );
      const retryAt = after + delay;
      backoffAttempts.set(key, { attempt: attempt + 1, retryAt });
      return DateTime.formatIso(DateTime.makeUnsafe(retryAt));
    };
    let acted = false;
    const poolDispatchedInSweep = new Map<string, number>();
    let earliestStaggerWakeAt = Infinity;
    for (const thread of candidates) {
      const key = runKey(thread);
      const poolQuota = thread.failureCode === "FLEETIX_POOL_QUOTA";
      const completedAtMs = runCompletedAtMs(thread);
      let backfilledResetAt: string | null = null;
      if (
        thread.usageLimitResetAt === null &&
        thread.limitRecovery?.runId !== thread.latestRunId &&
        preferences.autoResumeLimitedThreads &&
        !circuitBroken(thread) &&
        nowMs - completedAtMs <= MAX_OVERDUE_ARM_MS
      ) {
        const retryAt = poolQuota ? backoffAttempts.get(key)?.retryAt : undefined;
        if (retryAt !== undefined && retryAt > nowMs) {
          earliestStaggerWakeAt = Math.min(earliestStaggerWakeAt, retryAt);
          continue;
        }
        const pool = yield* checkEligibility(thread);
        if (poolQuota) {
          if (pool && pool.supported_accounts > 0) {
            backfilledResetAt = parseFutureResetAt(
              pool.verified_next_reset_at,
              Math.max(completedAtMs, nowMs),
            );
            if (backfilledResetAt === null) {
              const retryAt = Date.parse(nextResetAt(key, null, nowMs));
              earliestStaggerWakeAt = Math.min(earliestStaggerWakeAt, retryAt);
            } else {
              backoffAttempts.delete(key);
            }
          }
        } else {
          backfilledResetAt =
            pool && pool.supported_accounts > 0 && pool.eligible_accounts > 0
              ? DateTime.formatIso(DateTime.makeUnsafe(Math.max(nowMs, completedAtMs + 1)))
              : nextResetAt(key, pool && pool.supported_accounts > 0 ? pool : null, completedAtMs);
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        { backfilledResetAt },
      );
      if (command === null) continue;
      const onFailure = Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
          threadId: thread.id,
          cause,
        }),
      );
      if (command.type === "message.dispatch") {
        const retryAt = poolQuota ? backoffAttempts.get(key)?.retryAt : undefined;
        if (retryAt !== undefined && retryAt > nowMs) {
          earliestStaggerWakeAt = Math.min(earliestStaggerWakeAt, retryAt);
          continue;
        }
        const pool = yield* checkEligibility(thread);
        const depleted =
          pool !== null && pool.supported_accounts > 0 && pool.eligible_accounts <= 0;
        if (poolQuota && (depleted || (retryAt !== undefined && !pool?.eligible_accounts))) {
          // A depleted pool cannot replace verified evidence with a synthetic reset.
          const verified = depleted ? parseFutureResetAt(pool.verified_next_reset_at, nowMs) : null;
          if (verified === null) {
            const retryAt = Date.parse(nextResetAt(key, null, nowMs));
            earliestStaggerWakeAt = Math.min(earliestStaggerWakeAt, retryAt);
            continue;
          }
          backoffAttempts.delete(key);
        }
        if (pool && pool.supported_accounts > 0) {
          if (pool.eligible_accounts <= 0) {
            const resetAt = nextResetAt(key, pool, nowMs);
            const recovery = thread.limitRecovery;
            acted = true;
            yield* orchestrator
              .autoArmLimitRecovery({
                commandId: CommandId.make(
                  `limit-reschedule:${key}:${Date.parse(resetAt)}:${recovery?.requestId ?? "legacy"}`,
                ),
                threadId: thread.id,
                limitRecovery: {
                  runId: command.usageLimitContinuationOfRunId!,
                  resetAt,
                  autoResume: true,
                  snooze: recovery?.snooze === true,
                },
                rescheduleFromRequestId: recovery?.requestId ?? null,
              })
              .pipe(onFailure);
            continue;
          }
          const poolKey = `${pool.lane}:${pool.model}`;
          const capacityBudget = Math.max(1, Math.floor(pool.available_capacity_units));
          const notBefore = poolStaggerNextAt.get(poolKey);
          if (notBefore !== undefined && notBefore > nowMs) {
            earliestStaggerWakeAt = Math.min(earliestStaggerWakeAt, notBefore);
            continue;
          }
          const used = poolDispatchedInSweep.get(poolKey) ?? 0;
          const nextWaveAt = nowMs + config.wakeStaggerIntervalMs;
          if (used >= capacityBudget) {
            poolStaggerNextAt.set(poolKey, nextWaveAt);
            earliestStaggerWakeAt = Math.min(earliestStaggerWakeAt, nextWaveAt);
            continue;
          }
          poolDispatchedInSweep.set(poolKey, used + 1);
          if (used + 1 >= capacityBudget) poolStaggerNextAt.set(poolKey, nextWaveAt);
        }
        backoffAttempts.delete(key);
      }
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads
            .dispatch(command)
            .pipe(Effect.provideService(AuthorizedMessageThread, command.threadId));
        }
      }).pipe(onFailure);
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const dbWakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, Math.min(dbWakeAt ?? Infinity, earliestStaggerWakeAt), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
