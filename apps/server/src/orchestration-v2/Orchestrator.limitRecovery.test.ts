import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderEventIngestorV2 } from "./ProviderEventIngestor.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const verifiedRoute = "a".repeat(64);
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider session needed for dispatch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const databaseLayer = SqlitePersistence.layerMemory;
const { ProviderAdapterRegistryV2 } = ProviderAdapterRegistry;
const registry = (testAdapter: typeof adapter) =>
  Layer.effect(
    ProviderAdapterRegistryV2,
    Effect.map(ProviderAdapterRegistryV2, (base) => ({
      ...base,
      getFleetixPoolQuotaRoute: () => Effect.succeed(verifiedRoute),
    })),
  ).pipe(Layer.provide(ProviderAdapterRegistry.layerFromAdapters([testAdapter])));
const makeLayer = (autoResumeLimitedThreads: boolean, testAdapter = adapter) =>
  Layer.merge(
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer)),
    ProviderReplayHarness.layerWithRegistry({ name: "limit-recovery" }, registry(testAdapter), {
      databaseLayer,
      runEffectWorker: false,
      autoResumeLimitedThreads,
    }),
  );
const layer = makeLayer(true);
const antigravityAdapter = {
  ...adapter,
  instanceId: ProviderInstanceId.make("antigravity"),
  driver: ProviderDriverKind.make("antigravity"),
};
const antigravityLayer = makeLayer(true, antigravityAdapter);

const setupWithSelection = Effect.fnUntraced(function* (selection: typeof modelSelection) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make("thread:limit-recovery");
  const projectId = ProjectId.make("project:limit-recovery");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId,
    title: "Limit recovery",
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const message = (id: string) => ({
    type: "message.dispatch" as const,
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text: "Continue work",
    attachments: [],
    dispatchMode: { type: "start_immediately" as const },
    createdBy: "user" as const,
    creationSource: "web" as const,
  });
  yield* orchestrator.dispatch(message("initial"));
  const project = orchestrator.getThreadProjection(threadId);
  const initialRun = (yield* project).runs[0]!;
  const fail = (
    run: OrchestrationV2Run,
    options?: { progress?: boolean; unknownReset?: boolean; poolQuota?: boolean },
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
      yield* events.write({
        events: [
          {
            id: EventId.make(`${run.id}:failed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              status: "failed",
              startedAt: DateTime.subtract(now, { seconds: options?.progress ? 61 : 1 }),
              workStartedAt: DateTime.subtract(now, { seconds: options?.progress ? 61 : 1 }),
              completedAt: now,
            },
          },
          {
            id: EventId.make(`${run.id}:error`),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${run.id}:error`),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: options?.poolQuota ? "FLEETIX_POOL_QUOTA" : "usageLimitExceeded",
                retryable: true,
                resetAt: options?.unknownReset ? null : resetAt,
              },
            },
          },
        ],
      });
      return { runId: run.id, resetAt, autoResume: true };
    });
  const resume = (run: OrchestrationV2Run, requestId: CommandId, id = `resume:${run.id}`) =>
    orchestrator.dispatch({
      ...message(id),
      createdBy: "agent",
      creationSource: "server",
      usageLimitContinuationOfRunId: run.id,
      usageLimitRecoveryRequestId: requestId,
    });
  return { orchestrator, events, threadId, message, project, initialRun, fail, resume };
});
const setup = setupWithSelection(modelSelection);

it.effect.each([
  { name: "first bounce", history: 1, bounces: 1 },
  { name: "second bounce", history: 2, bounces: 2 },
  { name: "progress after two bounces", history: 3, bounces: 0 },
  { name: "third bounce", history: 3, bounces: 3 },
])("recovers after $name only when allowed", ({ history, bounces }) =>
  Effect.gen(function* () {
    const { orchestrator, events, threadId, initialRun, fail, resume, project } = yield* setup;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* fail(initialRun);
    let run = initialRun;
    const now = yield* DateTime.now;
    for (let index = 1; index <= history; index++) {
      const next: OrchestrationV2Run = {
        ...initialRun,
        id: RunId.make(`continuation:${index}`),
        rootNodeId: NodeId.make(`continuation:${index}`),
        userMessageId: MessageId.make(`continuation:${index}`),
        ordinal: index + 1,
        status: "failed",
        startedAt: DateTime.subtract(now, { seconds: 1 }),
        completedAt: now,
        usageLimitContinuationOfRunId: run.id,
      };
      yield* events.write({
        events: [
          {
            id: EventId.make(`continuation:${index}`),
            type: "run.created",
            threadId,
            runId: next.id,
            occurredAt: now,
            payload: next,
          },
        ],
      });
      run = next;
    }
    const limitRecovery = yield* fail(run, { progress: bounces === 0 });
    const scan = (snooze: boolean) =>
      Effect.map(store.getLimitRecoveryCandidates({ now, autoResume: true, snooze }), (rows) =>
        rows.find((entry) => entry.id === threadId),
      );
    const candidate = yield* scan(bounces === 3);
    assert.equal(candidate?.consecutiveZeroProgressBounces, bounces);
    assert.isUndefined(candidate?.poolQuotaContinuation);
    const commandId = CommandId.make("arm:history");
    yield* orchestrator.autoArmLimitRecovery({ commandId, threadId, limitRecovery });
    if (bounces === 3) {
      assert.isUndefined(yield* scan(false));
      assert.notEqual((yield* project).thread.limitRecovery?.runId, run.id);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId,
        threadId,
        limitRecovery,
      });
    }
    assert.equal((yield* project).thread.limitRecovery?.requestId, commandId);
    yield* TestClock.adjust("1 minute");
    yield* resume(run, commandId);
    assert.equal((yield* project).runs.at(-1)?.usageLimitContinuationOfRunId, run.id);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["mcp", "delegated", "user", "model-switch", "switch-with-queued"] as const)(
  "preserves or bypasses armed recovery for %s dispatches",
  (kind) =>
    Effect.gen(function* () {
      const { orchestrator, events, threadId, initialRun, message, fail, project, resume } =
        yield* setup;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const limitRecovery = yield* fail(initialRun, { unknownReset: true });
      const commandId = CommandId.make("arm");
      yield* orchestrator.autoArmLimitRecovery({ commandId, threadId, limitRecovery });
      const armed = (yield* project).thread.limitRecovery!;
      assert.equal(armed.requestId, commandId);
      if (kind === "model-switch") {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("manual-snooze"),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 2 })),
        });
      }
      yield* TestClock.adjust("1 minute");
      const dispatch = message("incoming");
      const delegatedCompletion = { parentRunId: initialRun.id, generation: 1, taskIds: [] };
      if (kind === "delegated") {
        const now = yield* DateTime.now;
        const limited = (yield* project).runs[0]!;
        yield* events.write({
          events: [
            {
              id: EventId.make("reserved"),
              type: "run.updated",
              threadId,
              runId: limited.id,
              occurredAt: now,
              payload: {
                ...limited,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId: dispatch.messageId, taskIds: [] },
                },
              },
            },
          ],
        });
      }
      yield* orchestrator.dispatch({
        ...dispatch,
        ...(kind === "mcp" || kind === "switch-with-queued"
          ? { createdBy: "agent", creationSource: "mcp" }
          : {}),
        ...(kind === "model-switch"
          ? {
              createdBy: "agent",
              creationSource: "mcp",
              modelSelection: { instanceId, model: "gpt-5.2-codex" },
            }
          : {}),
        ...(kind === "delegated"
          ? {
              createdBy: "agent",
              creationSource: "server",
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion,
            }
          : {}),
      });
      const dispatched = yield* project;
      const incoming = dispatched.runs.at(-1)!;
      if (kind === "user" || kind === "model-switch") {
        assert.equal(incoming.status, "starting");
        assert.isFalse(dispatched.thread.limitRecovery?.autoResume);
        assert.isNull(dispatched.thread.snoozedUntil);
        assert.lengthOf(yield* outbox.listByCommandId(dispatch.commandId), 1);
        return;
      }
      assert.equal(incoming.status, "queued");
      assert.isUndefined(incoming.queueHeld);
      assert.lengthOf(yield* outbox.listByCommandId(dispatch.commandId), 0);
      assert.deepEqual(dispatched.thread.limitRecovery, armed);
      assert.equal((yield* orchestrator.getThreadShell(threadId))?.latestRunId, initialRun.id);
      yield* orchestrator.resumeQueuedRuns;
      assert.equal((yield* project).runs.at(-1)?.status, "queued");
      yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make("command:resume:effect:queue-hold-retry:old"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.equal((yield* project).runs.at(-1)?.status, "queued");
      if (kind === "switch-with-queued") {
        const target = { instanceId, model: "gpt-5.2-codex" };
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("switch-selection"),
          threadId,
          modelSelection: target,
        });
        const switched = yield* project;
        assert.isFalse(switched.thread.limitRecovery?.autoResume);
        assert.deepInclude(
          switched.runs.find((run) => run.id === incoming.id),
          {
            status: "starting",
            modelSelection: target,
          },
        );
        return;
      }
      yield* resume(initialRun, commandId);
      const continuation = (yield* project).runs.at(-1)!;
      assert.equal(continuation.usageLimitContinuationOfRunId, initialRun.id);
      assert.equal(continuation.status, "starting");
      const now = yield* DateTime.now;
      const completed: OrchestrationV2DomainEvent = {
        id: EventId.make("recovered"),
        type: "run.updated",
        threadId,
        runId: continuation.id,
        occurredAt: now,
        payload: { ...continuation, status: "completed", startedAt: now, completedAt: now },
      };
      yield* events.write({ events: [completed] });
      yield* orchestrator.resumeQueuedRuns;
      assert.equal((yield* project).runs.find((run) => run.id === incoming.id)?.status, "starting");
    }).pipe(Effect.provide(layer)),
);

it.effect("reschedules only the current armed request and rejects the old wake", () =>
  Effect.gen(function* () {
    const { orchestrator, threadId, initialRun, fail, project, resume } = yield* setup;
    const limitRecovery = yield* fail(initialRun);
    const commandId = CommandId.make("original-arm");
    yield* orchestrator.autoArmLimitRecovery({ commandId, threadId, limitRecovery });
    const next = {
      commandId: CommandId.make("new-arm"),
      threadId,
      limitRecovery: {
        ...limitRecovery,
        resetAt: DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(limitRecovery.resetAt), { minutes: 1 }),
        ),
      },
    };
    yield* orchestrator.autoArmLimitRecovery({
      ...next,
      rescheduleFromRequestId: CommandId.make("stale-arm"),
    });
    assert.equal((yield* project).thread.limitRecovery?.requestId, commandId);
    yield* orchestrator.autoArmLimitRecovery({ ...next, rescheduleFromRequestId: commandId });
    assert.equal((yield* project).thread.limitRecovery?.requestId, next.commandId);
    yield* TestClock.adjust("2 minutes");
    yield* resume(initialRun, commandId, "stale-wake");
    assert.lengthOf((yield* project).runs, 1);
    yield* resume(initialRun, next.commandId);
    assert.equal((yield* project).runs.at(-1)?.usageLimitContinuationOfRunId, initialRun.id);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([true, false])(
  "defers a legacy wake and preserves snooze only when still snoozed (%s)",
  (stillSnoozed) =>
    Effect.gen(function* () {
      const { orchestrator, events, threadId, initialRun, fail, project } = yield* setup;
      const limitRecovery = { ...(yield* fail(initialRun)), snooze: true, autoResume: true };
      yield* events.write({
        events: [
          {
            id: EventId.make("legacy-wake"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...(yield* project).thread,
              snoozedUntil: stillSnoozed ? DateTime.makeUnsafe(limitRecovery.resetAt) : null,
              limitRecovery,
            },
          },
        ],
      });
      const resetAt = DateTime.formatIso(
        DateTime.add(DateTime.makeUnsafe(limitRecovery.resetAt), { minutes: 1 }),
      );
      const commandId = CommandId.make("postpone-legacy-wake");
      yield* orchestrator.autoArmLimitRecovery({
        commandId,
        threadId,
        limitRecovery: { ...limitRecovery, resetAt },
        rescheduleFromRequestId: null,
      });
      assert.deepEqual((yield* project).thread.limitRecovery, {
        ...limitRecovery,
        resetAt,
        snooze: stillSnoozed,
        requestId: commandId,
      });
      assert.equal((yield* project).thread.snoozedUntil == null, !stillSnoozed);
    }).pipe(Effect.provide(makeLayer(false))),
);

it.effect("re-arms when the provider reports a later reset than the stored wake", () =>
  Effect.gen(function* () {
    const { orchestrator, events, threadId, initialRun, fail, project } = yield* setup;
    const limitRecovery = yield* fail(initialRun);
    const now = yield* DateTime.now;
    yield* events.write({
      events: [
        {
          id: EventId.make("obsolete-wake"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...(yield* project).thread,
            limitRecovery: {
              ...limitRecovery,
              requestId: CommandId.make("obsolete-arm"),
              resetAt: DateTime.formatIso(DateTime.add(now, { seconds: 30 })),
              autoResume: true,
            },
          },
        },
      ],
    });
    const commandId = CommandId.make("corrected-arm");
    yield* orchestrator.autoArmLimitRecovery({ commandId, threadId, limitRecovery });
    assert.deepInclude((yield* project).thread.limitRecovery, {
      resetAt: limitRecovery.resetAt,
      requestId: commandId,
      autoResume: true,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([true, false])(
  "refuses untrusted Fleetix failures regardless of reset provenance (%s)",
  (unknownReset) =>
    Effect.gen(function* () {
      const { orchestrator, threadId, initialRun, fail, project, resume } = yield* setup;
      const limitRecovery = yield* fail(initialRun, { unknownReset, poolQuota: true });
      const commandId = CommandId.make("arm");
      yield* orchestrator.autoArmLimitRecovery({ commandId, threadId, limitRecovery });
      yield* TestClock.adjust("1 minute");
      yield* resume(initialRun, commandId);
      assert.lengthOf((yield* project).runs, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["ingestor", "worker"] as const)(
  "auto-resumes an attested Antigravity pool failure backfilled by the %s",
  (backfill) =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("antigravity");
      yield* (yield* ServerSettingsService).updateSettings({
        providerInstances: {
          [antigravityAdapter.instanceId]: { driver, enabled: true, config: {} },
        },
      });
      const { orchestrator, events, threadId, initialRun, project } = yield* setupWithSelection({
        instanceId: antigravityAdapter.instanceId,
        model: "gemini-4-neon",
      });
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
      yield* events.write({
        events: [
          {
            id: EventId.make("antigravity-failed"),
            type: "run.updated",
            threadId,
            runId: initialRun.id,
            occurredAt: now,
            payload: { ...initialRun, status: "failed", startedAt: now, completedAt: now },
          },
        ],
      });
      const ingestor = yield* ProviderEventIngestorV2;
      yield* ingestor.ingestNormalized({
        providerSessionId: ProviderSessionId.make("antigravity-session"),
        providerInstanceId: antigravityAdapter.instanceId,
        threadId,
        runId: initialRun.id,
        nodeId: initialRun.rootNodeId!,
        event: {
          type: "turn.terminal",
          driver,
          providerThreadId: ProviderThreadId.make("antigravity-thread"),
          providerTurnId: ProviderTurnId.make("antigravity-turn"),
          runOrdinal: initialRun.ordinal,
          failureItemOrdinal: 2,
          status: "failed",
          failure: {
            class: "usage_limit",
            message: "No eligible accounts in the pool.",
            code: "FLEETIX_POOL_QUOTA",
            retryable: true,
            fleetixPoolQuotaRoute: verifiedRoute,
          },
          threadDisposition: "reusable",
        },
      });
      const item = (yield* project).turnItems.find((item) => item.type === "error");
      assert.equal(item?.failure.fleetixPoolQuotaRoute, verifiedRoute);
      assert.equal(item?.failure.resetAt ?? null, backfill === "ingestor" ? resetAt : null);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const scan = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const candidates = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        });
        const thread = candidates.find((candidate) => candidate.id === threadId);
        if (!thread) throw new Error("Expected an Antigravity recovery candidate");
        return { thread, nowMs: DateTime.toEpochMillis(now) };
      });
      const pending = yield* scan;
      const arm = limitRecoveryCommand(pending.thread, true, pending.nowMs, false, {
        backfilledResetAt: backfill === "worker" ? resetAt : null,
      });
      if (arm?.type !== "thread.metadata.update" || arm.limitRecovery == null)
        throw new Error("Expected an automatic arm command");
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      });
      yield* TestClock.adjust("1 minute");
      const due = yield* scan;
      const resume = limitRecoveryCommand(due.thread, true, due.nowMs);
      if (resume?.type !== "message.dispatch") throw new Error("Expected an automatic wake");
      yield* orchestrator.dispatch(resume);
      assert.deepInclude((yield* project).runs.at(-1)!, {
        status: "starting",
        usageLimitContinuationOfRunId: initialRun.id,
      });
    }).pipe(
      Effect.provide(antigravityLayer),
      Effect.provideService(UsageLimitResetFallback, {
        resetAt: () =>
          Effect.map(DateTime.now, (now) =>
            backfill === "ingestor" ? DateTime.formatIso(DateTime.add(now, { minutes: 1 })) : null,
          ),
      }),
    ),
);
