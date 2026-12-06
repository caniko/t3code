// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Crypto has no PEM key import or Ed25519 verification.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- admission uses the filesystem's canonical realpath, not a normalized alias.
import { readFile, realpath } from "node:fs/promises";
import {
  type ModelSelection,
  type OrchestrationV2PaperclipPolicy,
  ProjectId,
  ProviderInstanceId,
  ProviderOptionSelections,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const admissionHeader = "m3-paperclip-admission";
export const admissionPublicKeyFile = Config.String("M3_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE").pipe(
  Effect.orElseSucceed(() => ""),
);
export const maxChildren = 6;

/** Server-only message authority, supplied after admission validation or by a trusted worker. */
export const AuthorizedMessageThread = Context.Reference<ThreadId | undefined>(
  "t3/orchestration-v2/PaperclipDispatchPolicy/AuthorizedMessageThread",
  { defaultValue: () => undefined },
);

/** Server-only authority to start a child of this authenticated MCP caller. */
export const AuthorizedDelegationParent = Context.Reference<ThreadId | undefined>(
  "t3/orchestration-v2/PaperclipDispatchPolicy/AuthorizedDelegationParent",
  { defaultValue: () => undefined },
);

const binding = Schema.Struct({
  projectId: ProjectId,
  projectUpdatedAt: Schema.String,
  workspaceRoot: Schema.String,
  primary: Schema.Struct({
    providerInstanceId: ProviderInstanceId,
    model: Schema.String,
    options: ProviderOptionSelections,
  }),
  requestId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  expiresAt: Schema.Int,
});
const Admission = Schema.Union([
  Schema.Struct({ ...binding.fields, action: Schema.Literal("start") }),
  Schema.Struct({ ...binding.fields, action: Schema.Literal("send"), threadId: ThreadId }),
]);
export type Admission = typeof Admission.Type;
const decodeAdmission = Schema.decodeUnknownOption(Schema.fromJsonString(Admission));

/** A short-lived controller capability, not a general MCP bearer or a mutable thread tag. */
export function verifyAdmission(token: string, key: KeyObject, now: number): Admission | undefined {
  const match = /^([\w-]{1,4096})\.([\w-]{86})$/.exec(token);
  if (match === null || key.asymmetricKeyType !== "ed25519" || key.type !== "public")
    return undefined;
  const [, payload, signature] = match;
  if (payload === undefined || signature === undefined) return undefined;
  if (
    !verify(
      null,
      Buffer.from(`m3-paperclip-launch-v1.${payload}`),
      key,
      Buffer.from(signature, "base64url"),
    )
  ) {
    return undefined;
  }
  const decoded = decodeAdmission(Buffer.from(payload, "base64url").toString("utf8"));
  if (
    decoded._tag === "None" ||
    decoded.value.expiresAt <= now ||
    decoded.value.expiresAt > now + 300
  ) {
    return undefined;
  }
  return decoded.value;
}

export const authenticateAdmission = (token: string): Effect.Effect<Admission | undefined> =>
  Effect.gen(function* () {
    const path = yield* admissionPublicKeyFile;
    if (path.length === 0) return undefined;
    const key = yield* Effect.promise(() =>
      readFile(path)
        .then((pem) => createPublicKey({ key: pem, format: "pem", type: "spki" }))
        .catch(() => undefined),
    );
    if (key === undefined) return undefined;
    return verifyAdmission(token, key, Math.floor((yield* Clock.currentTimeMillis) / 1000));
  });

export function allowedChild(selection: ModelSelection | undefined): boolean {
  if (selection?.instanceId !== "omp" || selection.options?.length !== 1) return false;
  const option = selection.options[0];
  if (option?.id !== "thinking") return false;
  const effort = option.value;
  return (
    (selection.model === "openai-codex/gpt-6.2-sol" &&
      (effort === "low" || effort === "medium" || effort === "high")) ||
    (selection.model === "openai-codex/gpt-6.2-astra" && effort === "xhigh")
  );
}

export function allowedPrimary(selection: ModelSelection | undefined): boolean {
  return (
    allowedChild(selection) ||
    (selection?.instanceId === "antigravity" &&
      selection.model === "gemini-4-neon" &&
      selection.options?.length === 1 &&
      selection.options[0]?.id === "thought_level" &&
      selection.options[0]?.value === "high")
  );
}

export function matchesPrimary(
  admission: Admission,
  selection: ModelSelection | undefined,
): selection is ModelSelection {
  return (
    selection !== undefined &&
    allowedPrimary(selection) &&
    modelSelectionsEqual(selection, {
      instanceId: admission.primary.providerInstanceId,
      model: admission.primary.model,
      options: admission.primary.options,
    })
  );
}

export function allowedThreadSelection(
  thread: {
    readonly id: ThreadId;
    readonly paperclipPolicy?: OrchestrationV2PaperclipPolicy | undefined;
  },
  selection: ModelSelection,
): boolean {
  const policy = thread.paperclipPolicy;
  if (policy === undefined) return true;
  return thread.id === policy.rootThreadId
    ? allowedPrimary(selection) && modelSelectionsEqual(policy.primary, selection)
    : allowedChild(selection);
}

export const matchesCheckout = (
  admission: Pick<Admission, "projectId" | "projectUpdatedAt" | "workspaceRoot">,
  project: { readonly id: ProjectId; readonly updatedAt: string; readonly workspaceRoot: string },
) =>
  admission.projectId !== project.id || admission.projectUpdatedAt !== project.updatedAt
    ? Effect.succeed(false)
    : Effect.promise(() =>
        realpath(project.workspaceRoot).then(
          (path) => path === admission.workspaceRoot,
          () => false,
        ),
      );
