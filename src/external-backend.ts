import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { request } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { backgroundKeys, type TerminalBackend, type TerminalClaim } from "./terminal-backend.js";

const MAX_FRAME = 64 * 1024;
const MAX_WRITE = 16 * 1024;
const DEPOT_ENV = /^(PATH|HOME|LANG|LC_[A-Z_]+|TMPDIR|CC_ACP_(SOCKET_DIR|PROBE_FILE|PROBE_COMMAND|MCP_CONFIGURED|IDLE_TIMEOUT_MS))$/;
const ERRORS: Record<string, string> = {
  "-32001": "busy",
  "-32002": "stale",
  "-32003": "unavailable",
  "-32004": "version mismatch",
  "-32005": "denied",
  "-32006": "uncertain outcome",
};

interface State {
  version: 1;
  generation: number;
  state: "absent" | "running" | "exited";
  hostId?: string;
  mcpConfigured?: boolean;
  relayURL?: string;
}

export class ExternalBackend implements TerminalBackend {
  readonly requiresTrustedDirectory = true;

  constructor(private readonly socket: string, private readonly owner: string) {
    if (!isAbsolute(socket) || !owner || /[\r\n]/.test(owner)) {
      throw new Error("External terminal backend requires an absolute socket path and an owner credential");
    }
  }

  async check(): Promise<void> {
    const dir = await lstat(dirname(this.socket));
    const sock = await lstat(this.socket);
    const uid = process.getuid?.();
    if (!dir.isDirectory() || !sock.isSocket() || uid === undefined
        || dir.uid !== uid || sock.uid !== uid || (dir.mode & 0o077) || (sock.mode & 0o077)) {
      throw new Error("External terminal provider socket and directory must be account-private");
    }
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const requestId = randomUUID();
    const frame = JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params: { version: 1, requestId, ...params } });
    if (Buffer.byteLength(frame) > MAX_FRAME) throw new Error("External terminal request exceeds frame limit");
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error(`External terminal ${method}: uncertain outcome`));
      const req = request({
        socketPath: this.socket, path: "/rpc", method: "POST", agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(frame), Authorization: `Bearer ${this.owner}` },
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_FRAME) req.destroy(new Error("Frame too large"));
          else chunks.push(chunk);
        });
        res.on("error", fail);
        res.on("end", () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (res.statusCode !== 200 || reply.jsonrpc !== "2.0" || reply.id !== requestId) return fail();
            if (reply.error) return reject(new Error(`External terminal ${method}: ${ERRORS[reply.error.code] ?? "provider error"}`));
            if (!Object.hasOwn(reply, "result")) return fail();
            resolve(reply.result);
          } catch {
            fail();
          }
        });
      });
      const timeout = setTimeout(() => req.destroy(new Error("RPC timed out")), 10_000);
      req.on("close", () => clearTimeout(timeout));
      req.on("error", fail);
      req.end(frame);
    });
  }

  async claim(sessionId: string): Promise<TerminalClaim> {
    await this.check();
    const initial = await this.rpc("host/claim", { sessionId }) as State;
    if (!initial || initial.version !== 1 || !Number.isSafeInteger(initial.generation) || initial.generation < 1
        || !["absent", "running", "exited"].includes(initial.state)
        || (initial.state === "running" && !initial.hostId)) {
      throw new Error("Invalid external terminal claim response");
    }
    let hostId = initial.hostId;
    const invoke = (method: string, args = {}) => this.rpc(`host/${method}`, {
      sessionId, generation: initial.generation, hostId, ...args,
    });
    const write = async (bytes: Buffer) => {
      if (!hostId || bytes.length > MAX_WRITE) throw new Error("Invalid external terminal write");
      await invoke("write", { data: bytes.toString("base64") });
    };
    return {
      running: initial.state === "running",
      mcpConfigured: initial.mcpConfigured,
      relayURL: initial.relayURL && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[a-f0-9]{48}$/.test(initial.relayURL) ? initial.relayURL : undefined,
      relaySocket: initial.relayURL ? join(dirname(this.socket), `mcp-${initial.generation}.sock`) : undefined,
      async bindMcp(names) { await invoke("mcp", { names: [...names].sort() }); },
      async startupStatus() {
        return await invoke("status") as { state: string; startupIssue?: string };
      },
      channelDirectory: join(dirname(this.socket), "mod"),
      async start({ cwd, argv, env }) {
        const result = await invoke("start", {
          executable: argv[0], argv: argv.slice(1), cwd,
          env: Object.fromEntries(Object.entries(env).filter(([key]) => DEPOT_ENV.test(key))),
          cols: 200, rows: 50,
        }) as { hostId?: string } | null;
        if (!result?.hostId) throw new Error("Invalid external terminal start response");
        hostId = result.hostId;
      },
      async stop() {
        if (!hostId) return;
        await invoke("stop");
        const state = await invoke("status") as { state?: string } | null;
        if (state?.state !== "exited" && state?.state !== "absent") {
          throw new Error("External terminal stop did not verify writer exit");
        }
      },
      async release() { await invoke("release"); },
      async enter() { throw new Error("External backend cannot confirm an unidentified dialog"); },
      confirmsDialogs: false,
      // 173: Escape only dismisses (a dialog cancels, never confirms)
      escape: () => write(Buffer.from("\x1b")),
      shiftTab: () => write(Buffer.from("\x1b[Z")),
      ctrlB: () => write(backgroundKeys().bytes),
      async typeCommand(text) {
        await write(Buffer.from(text));
        await sleep(200);
        await write(Buffer.from("\r"));
      },
    };
  }
}
