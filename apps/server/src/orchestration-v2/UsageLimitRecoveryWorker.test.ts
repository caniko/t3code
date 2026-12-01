import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ModelEligibility } from "../usage/cliproxyApi.ts";
import { UsageLimitModelEligibility } from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    model: "gemini-test",
    failureCode: null,
    consecutiveZeroProgressBounces: 0,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("backs off automatic arming after three zero-progress bounces, but allows snooze", () => {
    const thread = failedThread(HOUR_MS, -HOUR_MS);
    for (const consecutiveZeroProgressBounces of [0, 1, 2]) {
      const command = limitRecoveryCommand(
        { ...thread, consecutiveZeroProgressBounces },
        true,
        nowMs,
      );
      assert(command?.type === "thread.metadata.update");
      assert.isTrue(command.limitRecovery?.autoResume);
    }
    const broken = { ...thread, consecutiveZeroProgressBounces: 3 };
    assert.isNull(limitRecoveryCommand(broken, true, nowMs));
    const snooze = limitRecoveryCommand(broken, true, nowMs, true);
    assert(snooze?.type === "thread.metadata.update");
    assert.isFalse(snooze.limitRecovery?.autoResume);
    assert.isTrue(snooze.limitRecovery?.snooze);
    assert.equal(
      limitRecoveryCommand(
        {
          ...broken,
          limitRecovery: {
            runId: broken.latestRunId!,
            resetAt: broken.usageLimitResetAt!,
            autoResume: true,
          },
        },
        false,
        nowMs + HOUR_MS,
      )?.type,
      "message.dispatch",
    );
  });

  it("arms a recent failure with a backfilled reset, but does not revive an older failure", () => {
    const backfilledResetAt = iso(nowMs + HOUR_MS);
    const thread = { ...failedThread(HOUR_MS, 0), usageLimitResetAt: null };
    const command = limitRecoveryCommand(thread, true, nowMs, false, { backfilledResetAt });
    assert(command?.type === "thread.metadata.update");
    assert.equal(command.limitRecovery?.resetAt, backfilledResetAt);
    assert.isNull(
      limitRecoveryCommand(
        { ...thread, latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 24 * HOUR_MS - 1) },
        true,
        nowMs,
        false,
        { backfilledResetAt },
      ),
    );
  });

  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });

  it("only resumes a repeated pool quota failure after an explicit schedule", () => {
    const thread = { ...failedThread(6 * HOUR_MS, -HOUR_MS), poolQuotaContinuation: true };
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    const arm = limitRecoveryCommand(thread, true, nowMs, true);
    assert(arm?.type === "thread.metadata.update");
    assert.deepEqual(arm.limitRecovery, {
      runId: thread.latestRunId!,
      resetAt: thread.usageLimitResetAt!,
      autoResume: false,
      snooze: true,
    });
    assert.equal(
      limitRecoveryCommand(
        {
          ...thread,
          limitRecovery: {
            runId: thread.latestRunId!,
            resetAt: thread.usageLimitResetAt!,
            autoResume: true,
          },
        },
        false,
        nowMs + HOUR_MS,
      )?.type,
      "message.dispatch",
    );
  });
});

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const requestId = CommandId.make("armed");
const armedThread = (index: number) => {
  const thread = failedThread(HOUR_MS, 0);
  return {
    ...thread,
    id: ThreadId.make(`thread:${index}`),
    latestRunId: RunId.make(`run:${index}`),
    limitRecovery: {
      runId: RunId.make(`run:${index}`),
      resetAt: iso(nowMs),
      autoResume: true,
      snooze: true,
      requestId,
    },
  };
};
const poolState = (overrides: Partial<ModelEligibility> = {}): ModelEligibility => ({
  lane: "google",
  model: "gemini-test",
  supported_accounts: 4,
  eligible_accounts: 0,
  available_capacity_units: 0,
  total_capacity_units: 4,
  verified_next_reset_at: null,
  best_effort_next_reset_at: null,
  blocking_reasons: [],
  ...overrides,
});

type Arm = Parameters<Orchestrator.OrchestratorV2Shape["autoArmLimitRecovery"]>[0];
function withSweep<A, E, R>(
  candidates: ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>,
  initialPool: ModelEligibility | null | ((instanceId: string | undefined) => ModelEligibility),
  test: (input: {
    readonly sweep: (offset?: number) => Effect.Effect<void>;
    readonly setPool: (pool: ModelEligibility | null) => void;
    readonly arms: ReadonlyArray<Arm>;
    readonly dispatches: ReadonlyArray<ThreadId>;
    readonly checks: ReadonlyArray<number>;
    readonly endpoints: ReadonlyArray<string | null>;
    readonly reads: ReadonlyArray<number>;
  }) => Effect.Effect<A, E, R>,
  instances: Layer.Layer<ProviderInstanceRegistry> = Layer.mock(ProviderInstanceRegistry)({
    getInstance: () =>
      Effect.succeed({
        orchestrationAdapter: { getFleetixPoolQuotaRoute: () => Effect.succeed("proof") },
        snapshot: { getSnapshot: Effect.succeed({} as ServerProvider) },
      } as ProviderInstance),
  }),
) {
  return Effect.suspend(() => {
    let pool = initialPool;
    let work: Effect.Effect<void> = Effect.die("Worker did not register");
    const threads = new Map(candidates.map((thread) => [thread.id, thread]));
    const arms: Arm[] = [];
    const dispatches: ThreadId[] = [];
    const checks: number[] = [];
    const endpoints: Array<string | null> = [];
    const reads: number[] = [];
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Scheduler.Scheduler)({
            register: <E, R>(_name: string, effect: Effect.Effect<void, E, R>) =>
              Effect.map(Effect.context<R>(), (context) => {
                work = effect.pipe(Effect.provideContext(context), Effect.orDie);
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: ({ now }) =>
              Effect.sync(() => {
                const time = DateTime.toEpochMillis(now);
                reads.push(time - nowMs);
                // Like the SQL projection, omit armed threads until their scheduled reset.
                return Array.from(threads.values()).filter(
                  (thread) =>
                    thread.limitRecovery == null ||
                    Date.parse(thread.limitRecovery.resetAt) <= time,
                );
              }),
            getLimitRecoveryWakeAt: (now) =>
              Effect.sync(() => {
                const wakes = Array.from(threads.values())
                  .map((thread) => Date.parse(thread.limitRecovery?.resetAt ?? ""))
                  .filter((time) => time > DateTime.toEpochMillis(now));
                return wakes.length ? Math.min(...wakes) : null;
              }),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Effect.sync(() => {
                assert(command.type === "message.dispatch");
                dispatches.push(command.threadId);
                threads.delete(command.threadId);
                return { sequence: 0, storedEvents: [] };
              }),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            autoArmLimitRecovery: (input) =>
              Effect.sync(() => {
                arms.push(input);
                const thread = threads.get(input.threadId)!;
                threads.set(input.threadId, {
                  ...thread,
                  limitRecovery: {
                    ...input.limitRecovery,
                    autoResume: input.limitRecovery.autoResume ?? false,
                    requestId: input.commandId,
                  },
                });
              }),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: true,
            } as never),
            streamChanges: Stream.never,
          }),
          Layer.succeed(UsageLimitModelEligibility, {
            check: ({ providerInstanceId, endpoint }) =>
              Effect.map(Clock.currentTimeMillis, (time) => {
                checks.push(time - nowMs);
                endpoints.push(endpoint ?? null);
                return typeof pool === "function" ? pool(providerInstanceId) : pool;
              }),
          }),
          Layer.succeed(UsageLimitRecoveryWorker.UsageLimitRecoveryConfig, {
            backoffBaseMs: 1_000,
            backoffMaxMs: 2_500,
            wakeStaggerIntervalMs: 5_000,
          }),
        ),
      ),
    );
    return test({
      sweep: (offset = 0) =>
        TestClock.setTime(nowMs + offset).pipe(Effect.andThen(Effect.suspend(() => work))),
      setPool: (next) => {
        pool = next;
      },
      arms,
      dispatches,
      checks,
      endpoints,
      reads,
    }).pipe(Effect.provide(layer.pipe(Layer.provide(instances))));
  });
}

describe("closed-loop usage limit recovery", () => {
  const missingReset = { ...failedThread(HOUR_MS, 0), usageLimitResetAt: null };
  it.effect.each([
    {
      driver: "claudeAgent",
      type: "api-key",
      endpoint: "https://serving-hub.test/v1",
      checks: ["https://serving-hub.test/v1"],
    },
    { driver: "antigravity", type: "oauth-personal", endpoint: undefined, checks: [null] },
    { driver: "antigravity", type: "oauth-personal", endpoint: undefined, checks: [] },
    { driver: "antigravity", type: "api-key", endpoint: undefined, checks: [] },
  ] as const)(
    "uses the candidate instance's exact endpoint and auth method (%j)",
    ({ driver, type, endpoint, checks }) => {
      const candidate = { ...missingReset, driver: ProviderDriverKind.make(driver) };
      return withSweep(
        [candidate],
        poolState(),
        ({ sweep, endpoints }) =>
          Effect.gen(function* () {
            yield* sweep();
            assert.deepEqual(endpoints, [...checks]);
          }),
        Layer.mock(ProviderInstanceRegistry)({
          getInstance: (id) => {
            assert.equal(id, candidate.providerInstanceId);
            return Effect.succeed({
              orchestrationAdapter: {
                getFleetixPoolQuotaRoute: () =>
                  Effect.succeed(driver === "antigravity" && checks.length ? "proof" : undefined),
              },
              snapshot: {
                getSnapshot: Effect.succeed({ auth: { type, endpoint } } as ServerProvider),
              },
            } as ProviderInstance);
          },
        }),
      );
    },
  );
  it.effect("arms a Fleetix denial only from a verified reset on the attested route", () => {
    const candidate = {
      ...missingReset,
      driver: ProviderDriverKind.make("antigravity"),
      failureCode: "FLEETIX_POOL_QUOTA",
      fleetixPoolQuotaRoute: "proof",
    };
    const pool = poolState({ best_effort_next_reset_at: iso(nowMs + 9_000) });
    return withSweep([candidate], pool, ({ sweep, setPool, arms, dispatches }) =>
      Effect.gen(function* () {
        yield* sweep();
        assert.isEmpty(arms);
        setPool({ ...pool, verified_next_reset_at: iso(nowMs + 5_000) });
        yield* sweep(1_000);
        assert.equal(arms[0]?.limitRecovery.resetAt, iso(nowMs + 5_000));
        // A verified reset that proves premature must not be replaced by a synthetic one.
        setPool(pool);
        yield* sweep(5_000);
        assert.lengthOf(arms, 1);
        assert.isEmpty(dispatches);
        setPool(null);
        yield* sweep(6_000);
        assert.isEmpty(dispatches);
        setPool(poolState({ eligible_accounts: 1, available_capacity_units: 1 }));
        yield* sweep(8_000);
        assert.deepEqual(dispatches, [candidate.id]);
      }),
    );
  });
  it.effect.each([
    [iso(nowMs + 5_000), iso(nowMs + 9_000), 5_000],
    [null, iso(nowMs + 9_000), 9_000],
    ["2026-11-31T00:00:00Z", iso(nowMs + 9_000), 9_000],
    [iso(nowMs), iso(nowMs + 9_000), 9_000],
  ] as const)("backfills a missing reset (%j)", ([verified, bestEffort, expected]) =>
    withSweep(
      [missingReset],
      poolState({
        verified_next_reset_at: verified,
        best_effort_next_reset_at: bestEffort,
      }),
      ({ sweep, arms, dispatches }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.equal(arms[0]?.limitRecovery.resetAt, iso(nowMs + expected));
          assert.isEmpty(dispatches);
        }),
    ),
  );

  it.effect.each([null, poolState(), poolState({ supported_accounts: 0 })])(
    "backs off a missing reset without a usable proxy deadline (%j)",
    (pool) =>
      withSweep([missingReset], pool, ({ sweep, arms }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.equal(arms[0]?.limitRecovery.resetAt, iso(nowMs + 1_000));
        }),
      ),
  );

  it.effect("backfills an eligible pool at the current time and dispatches on the next sweep", () =>
    withSweep(
      [missingReset],
      poolState({ eligible_accounts: 1, available_capacity_units: 1 }),
      ({ sweep, arms, dispatches }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.equal(arms[0]?.limitRecovery.resetAt, iso(nowMs));
          yield* sweep();
          assert.deepEqual(dispatches, [missingReset.id]);
        }),
    ),
  );

  it.effect("reschedules the current request without dispatching when the pool is exhausted", () =>
    withSweep(
      [armedThread(1)],
      poolState({ verified_next_reset_at: iso(nowMs + 9_000) }),
      ({ sweep, arms, dispatches }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.deepEqual(arms, [
            {
              commandId: CommandId.make(`limit-reschedule:thread:1:run:1:${nowMs + 9_000}:armed`),
              threadId: ThreadId.make("thread:1"),
              limitRecovery: {
                runId: armedThread(1).latestRunId,
                resetAt: iso(nowMs + 9_000),
                autoResume: true,
                snooze: true,
              },
              rescheduleFromRequestId: requestId,
            },
          ]);
          assert.isEmpty(dispatches);
        }),
    ),
  );

  it.effect("caps exponential backoff across sweeps that omit not-yet-due runs", () =>
    withSweep([armedThread(1)], poolState(), ({ sweep, arms, dispatches, checks }) =>
      Effect.gen(function* () {
        for (const offset of [0, 500, 1_000, 1_500, 3_000, 3_500, 5_500]) yield* sweep(offset);
        assert.deepEqual(
          arms.map((arm) => arm.limitRecovery.resetAt),
          [1_000, 3_000, 5_500, 8_000].map((offset) => iso(nowMs + offset)),
        );
        assert.deepEqual(
          arms.map((arm) => arm.rescheduleFromRequestId),
          [requestId, ...arms.slice(0, -1).map((arm) => arm.commandId)],
        );
        assert.deepEqual(checks, [0, 1_000, 3_000, 5_500]);
        assert.isEmpty(dispatches);
      }),
    ),
  );

  it.effect("reschedules a legacy recovery with an explicit missing request ID", () => {
    const { requestId: _, ...legacy } = armedThread(1).limitRecovery;
    return withSweep(
      [{ ...armedThread(1), limitRecovery: legacy }],
      poolState(),
      ({ sweep, arms, dispatches }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.isNull(arms[0]?.rescheduleFromRequestId);
          assert.isEmpty(dispatches);
        }),
    );
  });

  it.effect.each([poolState({ eligible_accounts: 1 }), poolState({ supported_accounts: 0 }), null])(
    "dispatches normally when the pool is eligible or unavailable (%j)",
    (pool) =>
      withSweep([armedThread(1)], pool, ({ sweep, arms, dispatches }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.deepEqual(dispatches, [armedThread(1).id]);
          assert.isEmpty(arms);
        }),
      ),
  );

  it.effect.each([1, 2])("staggers a four-thread pool with capacity %s", (capacity) =>
    withSweep(
      [1, 2, 3, 4].map(armedThread),
      poolState({
        available_capacity_units: capacity,
        eligible_accounts: capacity,
      }),
      ({ sweep, setPool, arms, dispatches, checks, reads }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.lengthOf(dispatches, capacity);
          assert.deepEqual(checks, [0]); // One proxy request for all four threads.
          yield* sweep(1_000); // Confirms the state and records the stagger wake.
          if (capacity === 1) setPool(poolState());
          yield* sweep(4_999);
          assert.lengthOf(dispatches, capacity);
          assert.deepEqual(reads, [0, 1_000]);
          yield* sweep(5_000);
          assert.deepEqual(checks, [0, 1_000, 5_000]);
          if (capacity === 1) {
            assert.deepEqual(dispatches, [armedThread(1).id]);
            assert.deepEqual(
              arms.map((arm) => arm.threadId),
              [2, 3, 4].map((i) => armedThread(i).id),
            );
            assert.isTrue(arms.every((arm) => arm.rescheduleFromRequestId === requestId));
          } else {
            assert.deepEqual(
              dispatches,
              [1, 2, 3, 4].map((i) => armedThread(i).id),
            );
            assert.isEmpty(arms);
          }
        }),
    ),
  );

  it.effect("defers when another selection reports less capacity for the same pool", () => {
    const first = armedThread(1);
    const second = { ...armedThread(2), providerInstanceId: ProviderInstanceId.make("other") };
    return withSweep(
      [first, second],
      (instanceId) =>
        poolState({
          eligible_accounts: 1,
          available_capacity_units: instanceId === first.providerInstanceId ? 2 : 1,
        }),
      ({ sweep, dispatches, checks }) =>
        Effect.gen(function* () {
          yield* sweep();
          assert.deepEqual(dispatches, [first.id]);
          assert.deepEqual(checks, [0, 0]);
          yield* sweep(5_000);
          assert.deepEqual(dispatches, [first.id, second.id]);
        }),
    );
  });
});
