// @effect-diagnostics-next-line nodeBuiltinImport:off -- test signs controller tokens with a generated Ed25519 keypair.
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ProviderInstanceId, ThreadId, type ModelSelection } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { describe, expect, it } from "vite-plus/test";
import {
  allowedChild,
  allowedThreadSelection,
  authenticateAdmission,
  verifyAdmission,
  type Admission,
} from "./PaperclipDispatchPolicy.ts";

const neon = (effort: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: effort }],
});
const omp = (model: string, effort: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("omp"),
  model: `openai-codex/gpt-6.2-${model}`,
  options: [{ id: "thinking", value: effort }],
});
const rootThreadId = ThreadId.make("paperclip-root");
const projectId = ProjectId.make("paperclip-project");
const binding = { projectId, projectUpdatedAt: "2026-01-01T00:00:00Z", workspaceRoot: "/checkout" };
const { privateKey, publicKey: key } = generateKeyPairSync("ed25519");
const now = 100;
function sign(claim: Admission, purpose = "m3-paperclip-launch-v1") {
  const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${payload}.${signBytes(null, Buffer.from(`${purpose}.${payload}`), privateKey).toString("base64url")}`;
}

describe("Paperclip admission and persisted run policy", () => {
  it("authenticates action and target with a distinct key purpose and bounded expiry", () => {
    const claim: Admission = {
      ...binding,
      action: "send",
      threadId: rootThreadId,
      expiresAt: now + 300,
      requestId: "wake-42",
      primary: {
        providerInstanceId: neon("high").instanceId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      },
    };
    const token = sign(claim);
    expect(verifyAdmission(token, key, now)).toEqual(claim);
    expect(verifyAdmission(sign(claim, "m3-paperclip-stop-v1"), key, now)).toBeUndefined();
    expect(verifyAdmission(sign({ ...claim, expiresAt: now + 301 }), key, now)).toBeUndefined();
    expect(verifyAdmission(token, key, claim.expiresAt)).toBeUndefined();
    expect(verifyAdmission(token, generateKeyPairSync("ed25519").publicKey, now)).toBeUndefined();
    const [payload, signature] = token.split(".");
    expect(verifyAdmission(`${payload}A.${signature}`, key, now)).toBeUndefined();
  });

  it("authenticates Paperclip only with the configured server public key", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pem = yield* fs.makeTempFileScoped();
        yield* fs.writeFileString(pem, key.export({ type: "spki", format: "pem" }).toString());
        const claim: Admission = {
          ...binding,
          action: "start",
          requestId: "launch-43",
          expiresAt: Math.floor((yield* Clock.currentTimeMillis) / 1000) + 60,
          primary: {
            providerInstanceId: neon("high").instanceId,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "high" }],
          },
        };
        const authenticate = authenticateAdmission(sign(claim));
        expect(
          yield* authenticate.pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { M3_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE: pem } }),
              ),
            ),
          ),
        ).toEqual(claim);
        expect(
          yield* authenticate.pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          ),
        ).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    ));

  it("keeps the root immutable and allows only explicit Sol/Astra child tuples", () => {
    const paperclipPolicy = { ...binding, rootThreadId, primary: neon("high") };
    const root = { id: rootThreadId, paperclipPolicy };
    const child = { id: ThreadId.make("paperclip-child"), paperclipPolicy };
    expect(allowedThreadSelection(root, neon("high"))).toBe(true);
    expect(allowedThreadSelection(root, omp("sol", "high"))).toBe(false);
    for (const effort of ["low", "medium", "high"]) {
      expect(allowedThreadSelection(child, omp("sol", effort))).toBe(true);
    }
    expect(allowedThreadSelection(child, omp("astra", "xhigh"))).toBe(true);
    expect(allowedChild(undefined)).toBe(false);
    for (const banned of [
      neon("high"),
      neon("medium"),
      neon("xhigh"),
      neon("max"),
      { ...neon("high"), model: "gemini-4-hydrogen" },
      omp("sol", "xhigh"),
      omp("astra", "high"),
    ]) {
      expect(allowedThreadSelection(child, banned)).toBe(false);
    }
  });
});
