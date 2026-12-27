import type { ModelInfo } from "@opencode/client";
import { describe, expect, it } from "vite-plus/test";
import { newestOfFamilies } from "./models.ts";

const DAY = 24 * 60 * 60 * 1000;

const model = (id: string, family: string, daysAgo: number) =>
  ({
    id,
    name: id,
    providerID: "openai",
    family,
    time: { released: Date.now() - daysAgo * DAY },
    cost: [],
  }) as unknown as ModelInfo;

describe("newestOfFamilies", () => {
  it("shows the newest of each family of the last six months", () => {
    const shown = newestOfFamilies([
      model("claude-opus-5", "claude-opus", 90),
      model("claude-opus-5-5", "claude-opus", 10),
      model("claude-haiku-4", "claude-haiku", 400),
    ]);
    expect([...shown]).toEqual(["openai/claude-opus-5-5"]);
  });

  it("prefers a model to its special editions, even later ones", () => {
    const shown = newestOfFamilies([
      model("gpt-6.2-sol-healthcare", "gpt-sol", 5),
      model("gpt-6.2-sol-fast", "gpt-sol", 12),
      model("gpt-6.2-sol", "gpt-sol", 12),
      model("gpt-6.1-sol", "gpt-sol", 60),
    ]);
    expect([...shown]).toEqual(["openai/gpt-6.2-sol"]);
  });
});
