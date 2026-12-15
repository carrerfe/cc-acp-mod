import { expect, test } from "vitest";
import { buildModelList, initialModelId, parseModelConfig, resolveModelId } from "./models.js";

test("built-in catalogue is used when nothing is configured", () => {
  const ids = buildModelList({}).map((m) => m.id);
  expect(ids).toEqual(["default", "opus", "sonnet", "haiku"]);
  expect(initialModelId({})).toBe("default");
});

test("CLAUDE_MODEL_CONFIG overrides and extends the catalogue (array and map forms)", () => {
  const array = JSON.stringify([{ id: "opus", name: "Big", description: "d" }, { id: "x-1" }]);
  const list = buildModelList({ CLAUDE_MODEL_CONFIG: array });
  expect(list.find((m) => m.id === "opus")).toEqual({ id: "opus", name: "Big", description: "d" });
  expect(list.find((m) => m.id === "x-1")).toEqual({ id: "x-1", name: "x-1" });
  expect(parseModelConfig(JSON.stringify({ a: { name: "A" }, b: {} }))).toEqual([
    { id: "a", name: "A" },
    { id: "b", name: "b" },
  ]);
});

test("malformed CLAUDE_MODEL_CONFIG is ignored", () => {
  expect(parseModelConfig("{nope")).toEqual([]);
  expect(buildModelList({ CLAUDE_MODEL_CONFIG: "[1,2]" })).toHaveLength(4);
});

test("ANTHROPIC_MODEL selects the initial model and is listed even when unknown", () => {
  const env = { ANTHROPIC_MODEL: "claude-custom-9" };
  expect(initialModelId(env)).toBe("claude-custom-9");
  expect(buildModelList(env).some((m) => m.id === "claude-custom-9")).toBe(true);
});

test("modelArgs omits --model for the default model", async () => {
  const { modelArgs } = await import("./host-session.js");
  expect(modelArgs({})).toEqual([]);
  expect(modelArgs({ ANTHROPIC_MODEL: "opus" })).toEqual(["--model", "opus"]);
});

test("additionalDirectories become one --add-dir per path", async () => {
  const { addDirArgs } = await import("./host-session.js");
  expect(addDirArgs(undefined)).toEqual([]);
  expect(addDirArgs(["/a", "/b"])).toEqual(["--add-dir", "/a", "--add-dir", "/b"]);
});

test("resolveModelId matches exact ids and maps full model names to their alias", () => {
  const models = buildModelList({});
  expect(resolveModelId(models, "sonnet")).toBe("sonnet");
  expect(resolveModelId(models, "claude-sonnet-5-5")).toBe("sonnet");
  expect(resolveModelId(models, "claude-opus-5-5")).toBe("opus");
  expect(resolveModelId(models, "gpt-5")).toBeUndefined();
  expect(resolveModelId(models, "claude-default-1")).toBeUndefined();
});


test("132: alias env targets are listed and isModelId guards /model arguments", async () => {
  const { buildModelList, isModelId } = await import("./models.js");
  const ids = buildModelList({ ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "bad id" } as NodeJS.ProcessEnv,
    [{ id: "claude-opus-5-5", name: "claude-opus-5-5" }]).map((m) => m.id);
  expect(ids).toEqual(["default", "opus", "sonnet", "haiku", "claude-sonnet-5-5", "claude-opus-5-5"]);
  for (const ok of ["claude-opus-5-5", "claude-opus-5-5[1m]", "us.anthropic.claude-opus-5-5-v1:0",
    "arn:aws:bedrock:us-east-1:123:inference-profile/x", "opus"]) expect(isModelId(ok)).toBe(true);
  for (const bad of ["", "a b", "x\ny", "-x", "a\"b", "a'b", "a".repeat(201)]) expect(isModelId(bad)).toBe(false);
});
