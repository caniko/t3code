import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { paperclipNeedsAttention, presentThreadShell, threadInListView } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

describe("thread list views", () => {
  const shell = (tags: string[], pending: "approval" | "user_input" | null = null) =>
    presentThreadShell(EnvironmentId.make("local"), { ...v2ThreadShell, tags }, pending);

  it("separates only the exact Paperclip tag and keeps all searchable", () => {
    const ordinary = shell([]);
    const tagged = shell(["paperclip"]);
    const capitalized = shell(["Paperclip"]);
    expect(
      [ordinary, tagged, capitalized].filter((thread) => threadInListView(thread, "threads")),
    ).toEqual([ordinary, capitalized]);
    expect(
      [ordinary, tagged, capitalized].filter((thread) => threadInListView(thread, "paperclip")),
    ).toEqual([tagged]);
    expect([ordinary, tagged, capitalized].every((thread) => threadInListView(thread, "all"))).toBe(
      true,
    );
  });

  it("counts actionable requests on Paperclip threads only", () => {
    const tagged = shell(["paperclip"]);
    expect(paperclipNeedsAttention(tagged)).toBe(false);
    expect(paperclipNeedsAttention({ ...tagged, hasPendingApprovals: true })).toBe(true);
    expect(paperclipNeedsAttention({ ...tagged, hasPendingUserInput: true })).toBe(true);
    expect(paperclipNeedsAttention(shell(["paperclip"], "approval"))).toBe(true);
    expect(paperclipNeedsAttention({ ...shell([]), hasPendingUserInput: true })).toBe(false);
  });
});
