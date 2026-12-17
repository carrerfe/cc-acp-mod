import { readFile, rename, writeFile } from "node:fs/promises";
import { claudeConfigFile } from "./paths.js";
import { run } from "./process.js";

export const MIN_CLAUDE_VERSION = "2.1.293";

export function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * 166: the first Claude Code verified to take a Mod prompt submitted with
 * `wait: false` into the running turn; the Mod applies the same floor.
 */
export const MIN_STEERING_CLAUDE_VERSION = "2.1.333";

/** Whether the installed Claude Code can be steered mid-turn; false when it can't be run. */
export async function claudeSteeringAvailable(executable = "claude", env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const { stdout } = await run(executable, ["--version"], { env });
    const installed = /\d+\.\d+\.\d+/.exec(stdout)?.[0];
    return installed !== undefined && compareVersions(installed, MIN_STEERING_CLAUDE_VERSION) >= 0;
  } catch {
    return false;
  }
}

export async function checkClaudeVersion(executable: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await run(executable, ["--version"], { env }));
  } catch (err) {
    throw new Error(`Cannot run ${executable} --version: ${(err as Error).message}`);
  }
  const installed = /\d+\.\d+\.\d+/.exec(stdout)?.[0];
  if (!installed) throw new Error(`Could not parse Claude Code version from "${stdout.trim()}"`);
  if (compareVersions(installed, MIN_CLAUDE_VERSION) < 0) {
    throw new Error(`Claude Code ${installed} is installed but cc-acp requires at least ${MIN_CLAUDE_VERSION}`);
  }
}

export async function trustDirectory(cwd: string, env: NodeJS.ProcessEnv = process.env, requireExisting = false): Promise<void> {
  const file = claudeConfigFile(env);
  let config: { projects?: Record<string, Record<string, unknown>> } = {};
  try {
    config = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  config.projects ??= {};
  const project = (config.projects[cwd] ??= {});
  if (project.hasTrustDialogAccepted === true) return;
  if (requireExisting) throw new Error("External terminal backend requires a trusted working directory");
  project.hasTrustDialogAccepted = true;
  const tmp = `${file}.cc-acp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  await rename(tmp, file);
}
