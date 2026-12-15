export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
}

export const MODEL_CONFIG_ID = "model";

export const BUILT_IN_MODELS: ModelInfo[] = [
  { id: "default", name: "Default", description: "Claude Code's recommended model" },
  { id: "opus", name: "Opus", description: "Most capable model" },
  { id: "sonnet", name: "Sonnet", description: "Fast, capable model" },
  { id: "haiku", name: "Haiku", description: "Fastest model" },
];

/** CLAUDE_MODEL_CONFIG is JSON: an array of `{id, name?, description?}` or a map of `id -> {name?, description?}`. */
export function parseModelConfig(raw: string | undefined): ModelInfo[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries: [string, Record<string, unknown>][] = Array.isArray(parsed)
    ? parsed.filter(isRecord).map((m) => [String(m.id ?? ""), m])
    : isRecord(parsed)
      ? Object.entries(parsed).map(([id, m]) => [id, isRecord(m) ? m : {}])
      : [];
  return entries
    .filter(([id]) => id !== "")
    .map(([id, m]) => ({
      id,
      name: typeof m.name === "string" ? m.name : id,
      ...(typeof m.description === "string" ? { description: m.description } : {}),
    }));
}

/** Claude Code's alias overrides: when set, the full ids the aliases point at. */
const ALIAS_ENV: [alias: string, env: string][] = [
  ["opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"],
  ["sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"],
  ["haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"],
];

export function buildModelList(env: NodeJS.ProcessEnv, learned: Iterable<ModelInfo> = []): ModelInfo[] {
  const byId = new Map(BUILT_IN_MODELS.map((m) => [m.id, m]));
  for (const m of parseModelConfig(env.CLAUDE_MODEL_CONFIG)) byId.set(m.id, m);
  const initial = env.ANTHROPIC_MODEL;
  if (initial && !byId.has(initial)) byId.set(initial, { id: initial, name: initial });
  for (const [alias, key] of ALIAS_ENV) {
    const id = env[key];
    if (id && isModelId(id) && !byId.has(id)) byId.set(id, { id, name: id, description: `${alias} (${key})` });
  }
  for (const m of learned) if (!byId.has(m.id)) byId.set(m.id, m);
  return [...byId.values()];
}

/**
 * Whether a string is safe to hand to `/model <id>` as one argument: model
 * ids, provider ids (`us.anthropic.…`, ARNs, `vertex/…`) and the `[1m]`
 * context suffix pass; whitespace, quotes and control characters do not.
 */
export function isModelId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]{0,199}$/.test(id);
}

export function initialModelId(env: NodeJS.ProcessEnv): string {
  return env.ANTHROPIC_MODEL || BUILT_IN_MODELS[0]!.id;
}

/**
 * Whether the model Claude Code reports after `/model <requested>` is the one
 * asked for: the same id (a context suffix such as `[1m]` allowed), or, for
 * the opus/sonnet/haiku aliases, a model proven to be that alias — its
 * ANTHROPIC_DEFAULT_*_MODEL override or a `claude-<alias>-…` id (provider
 * prefixes such as `us.anthropic.` allowed). `default` has no checkable
 * target: any report without a `/model` error counts.
 */
export function modelSatisfies(requested: string, effective: string | undefined, env: NodeJS.ProcessEnv = {}): boolean {
  if (requested === "default") return true;
  if (!effective) return false;
  if (effective === requested || effective.startsWith(`${requested}[`)) return true;
  const alias = ALIAS_ENV.find(([a]) => a === requested);
  if (!alias) return false;
  const override = env[alias[1]];
  if (override) return effective === override || effective.startsWith(`${override}[`);
  return new RegExp(`(^|[./:])claude-${requested}-`).test(effective);
}

export function resolveModelId(models: ModelInfo[], requested: string): string | undefined {
  if (models.some((m) => m.id === requested)) return requested;
  const words = requested.toLowerCase().split(/[^a-z0-9]+/);
  return models.find((m) => m.id !== "default" && words.includes(m.id.toLowerCase()))?.id;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
