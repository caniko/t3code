import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

// Model and effort writes can succeed even when the reported value differs or disappears.
const agent = String.raw`
const { createInterface } = require('node:readline');
const [phase, outcome] = process.argv.slice(1);
const sessionId = 'test-session';
const model = 'gemini-4-neon';
const otherModel = 'gemini-4-hydrogen';
const option = (id, currentValue, values) => ({
  type: 'select', id, name: id, category: id, currentValue,
  options: values.map(value => ({ value, name: value })),
});
const config = (report) => [
  ...(report === 'missing-model' ? [] : [option('model', report === 'model' ? otherModel : model, [model, otherModel])]),
  ...(report === 'missing-thought' ? [] : [option('thought_level', report === 'thought' ? 'low' : 'high', ['low', 'high'])]),
];
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1 } });
      break;
    case 'session/new':
      send({ id, result: { sessionId, configOptions: config('exact') } });
      break;
    case 'session/set_config_option':
      send({ id, result: { configOptions: config(outcome) } });
      break;
    case 'session/prompt':
      if (phase !== 'cold') {
        send({ method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'config_option_update', configOptions: config(outcome) },
        } });
      }
      if (phase === 'steer') break;
      send({ id, result: { stopReason: 'end_turn' } });
      break;
    default:
      send({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
  }
});
`;

const scenarios = [
  ["missing-model", "model required: requested gemini-4-neon, got missing"],
  ["model", "model required: requested gemini-4-neon, got gemini-4-hydrogen"],
  ["missing-thought", "thought_level required: requested high, got missing"],
  ["thought", "thought_level required: requested high, got low"],
  ["exact", undefined],
] as const;

it.live.each(
  (["cold", "warm", "steer"] as const).flatMap((phase) =>
    scenarios
      .filter(([outcome]) => phase !== "steer" || outcome === "model" || outcome === "thought")
      .map(([outcome, reason]) => ({ phase, outcome, reason })),
  ),
)(
  "verifies effective selection before a $phase ACP prompt ($outcome)",
  ({ phase, outcome, reason }) =>
    Effect.gen(function* () {
      let sent = 0;
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: process.execPath,
          args: ["--input-type=commonjs", "-e", agent, phase, outcome],
        },
        cwd: process.cwd(),
        clientInfo: { name: "exact-selection-test", version: "0.0.0" },
        requestLogger: ({ method, status }) =>
          Effect.sync(() => {
            if (method === "session/prompt" && status === "started") sent++;
          }),
      });
      yield* runtime.start();
      const payload = { prompt: [{ type: "text" as const, text: "Review the changes." }] };
      const strict = { requiredSelection: { model: "gemini-4-neon", thoughtLevel: "high" } };
      if (phase === "cold") {
        yield* runtime.setConfigOption("thought_level", "high", { resendCurrentValue: true });
      } else {
        const released = yield* Deferred.make<void>();
        if (phase === "steer") {
          yield* runtime.prompt(payload, { ...strict, released }).pipe(Effect.forkScoped);
        } else {
          yield* runtime.prompt(payload, strict);
        }
        if (outcome !== "exact") {
          yield* runtime.configOptionChanges.pipe(
            Stream.filter(
              (options) =>
                options.find((option) => option.id === "model")?.currentValue !== "gemini-4-neon" ||
                options.find((option) => option.id === "thought_level")?.currentValue !== "high",
            ),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.tap((changed) => Effect.sync(() => assert.isTrue(changed))),
          );
        }
        yield* Deferred.succeed(released, undefined);
      }
      if (reason === undefined) {
        assert.equal((yield* runtime.prompt(payload, strict)).stopReason, "end_turn");
        assert.equal(sent, phase === "cold" ? 1 : 2);
      } else {
        const error = yield* runtime.prompt(payload, strict).pipe(Effect.flip);
        assert.include(error.message, reason);
        assert.equal(sent, phase === "cold" ? 0 : 1);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
