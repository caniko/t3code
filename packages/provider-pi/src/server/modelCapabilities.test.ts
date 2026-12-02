import { assert, describe, it } from "@effect/vitest";

import { piModelCapabilities } from "./modelCapabilities.ts";

function thinkingOptionIds(model: unknown, defaultThinkingLevel?: string) {
  const descriptor = piModelCapabilities(model, defaultThinkingLevel).optionDescriptors?.find(
    (entry) => entry.id === "thinking",
  );
  if (descriptor?.type !== "select") return { ids: [], defaultId: undefined };
  return {
    ids: descriptor.options.map((option) => option.id),
    defaultId: descriptor.options.find((option) => option.isDefault)?.id,
  };
}

describe("piModelCapabilities", () => {
  it("uses OMP thinking.efforts instead of the Pi fallback ladder", () => {
    const sol = {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      reasoning: true,
      thinking: {
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        prefixBinding: true,
      },
    };
    assert.deepEqual(thinkingOptionIds(sol), {
      ids: ["off", "low", "medium", "high", "xhigh", "max"],
      defaultId: undefined,
    });
    assert.deepEqual(thinkingOptionIds(sol, "xhigh"), {
      ids: ["off", "low", "medium", "high", "xhigh", "max"],
      defaultId: "xhigh",
    });
    assert.deepEqual(thinkingOptionIds(sol, "minimal"), {
      ids: ["off", "low", "medium", "high", "xhigh", "max"],
      defaultId: "low",
    });
  });

  it("omits off when OMP marks thinking.requiresEffort and falls back to thinking.defaultLevel", () => {
    const mandatory = {
      provider: "openai",
      id: "o3",
      reasoning: true,
      thinking: {
        mode: "effort",
        efforts: ["low", "medium", "high"],
        requiresEffort: true,
        defaultLevel: "medium",
      },
    };
    assert.deepEqual(thinkingOptionIds(mandatory), {
      ids: ["low", "medium", "high"],
      defaultId: "medium",
    });
    assert.deepEqual(thinkingOptionIds(mandatory, "high"), {
      ids: ["low", "medium", "high"],
      defaultId: "high",
    });
  });

  it("ignores unknown OMP effort entries while preserving Pi thinkingLevelMap and fallback", () => {
    assert.deepEqual(
      thinkingOptionIds({
        provider: "openai-codex",
        id: "gpt-6.2-sol",
        reasoning: true,
        thinking: {
          mode: "effort",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
      }),
      {
        ids: ["off", "low", "medium", "high", "xhigh", "max"],
        defaultId: undefined,
      },
    );

    assert.deepEqual(
      thinkingOptionIds({
        provider: "openrouter",
        id: "deepseek/deepseek-v4-flash",
        reasoning: true,
        thinkingLevelMap: {
          off: "none",
          minimal: null,
          low: null,
          medium: null,
          high: "high",
          xhigh: "xhigh",
          max: null,
        },
      }),
      {
        ids: ["off", "high", "xhigh"],
        defaultId: undefined,
      },
    );

    assert.deepEqual(
      thinkingOptionIds({
        provider: "anthropic",
        id: "claude-sonnet-4",
        reasoning: true,
      }),
      {
        ids: ["off", "minimal", "low", "medium", "high"],
        defaultId: undefined,
      },
    );
  });
});
