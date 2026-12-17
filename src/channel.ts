import { chmod, lstat, mkdir, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { createConnection, createServer as createNetServer, type Server as NetServer } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { json } from "node:stream/consumers";
import { POLL_WINDOW_MS, type Command, type Hello, type ModEvent, type PermissionDecision } from "./protocol.js";

const OWNERSHIP_CHECK_MS = 500;

export function waitFor<T>(waiters: Array<(value: T) => void>, timeoutMs: number, onTimeout: T): Promise<T> {
  return new Promise((resolve) => {
    const done = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(done), 1);
      resolve(onTimeout);
    }, timeoutMs);
    waiters.push(done);
  });
}

type Waiter = { resolve: (cmd: Command | null) => void; timer: NodeJS.Timeout };

export class SessionChannel {
  private server?: Server;
  private lock?: NetServer;
  private helloResolve!: (hello: Hello) => void;
  private helloPromise: Promise<Hello>;
  private turnActive = false;
  private readonly idleWaiters: Array<(idle: boolean) => void> = [];
  private readonly commands: Command[] = [];
  private waiter?: Waiter;
  private readonly answers = new Map<string, PermissionDecision>();
  private readonly liveHooks = new Set<string>();
  private readonly answerWaiters = new Map<string, { resolve: (d: PermissionDecision | null) => void; timer: NodeJS.Timeout }>();
  onEvent: (event: ModEvent) => void = () => {};
  onDisplaced: () => void = () => {};
  private inode?: number;
  private watcher?: NodeJS.Timeout;
  private displaced = false;
  private helloed = false;
  private buffered = 0;
  private received = 0;
  private readonly bufferedWaiters: Array<(value: void) => void> = [];

  constructor(readonly path: string, private readonly pollWindowMs = POLL_WINDOW_MS, private readonly sessionId?: string, private readonly externalHooks = false) {
    this.helloPromise = new Promise((resolve) => (this.helloResolve = resolve));
  }

  expectHello(): void {
    this.helloed = false;
    this.helloPromise = new Promise((resolve) => (this.helloResolve = resolve));
  }

  waitForIdle(timeoutMs: number): Promise<boolean> {
    if (!this.turnActive) return Promise.resolve(true);
    return waitFor(this.idleWaiters, timeoutMs, false);
  }

  private trackTurn(event: ModEvent): void {
    if (event.type === "turn_started") this.turnActive = true;
    if (event.type !== "turn_completed") return;
    this.turnActive = false;
    for (const done of this.idleWaiters.splice(0)) done(true);
  }

  async listen(): Promise<void> {
    if (process.platform === "linux" && Buffer.byteLength(this.path) >= 108) {
      throw new Error("Mod socket path exceeds the Linux Unix socket limit");
    }
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    if (this.sessionId) {
      if (process.platform === "linux") {
        const lock = createNetServer((socket) => socket.destroy());
        const key = createHash("sha256").update(this.path).digest("hex");
        await new Promise<void>((resolve, reject) => {
          lock.once("error", reject);
          lock.listen(`\0cc-acp-${process.getuid?.()}-${key}`, resolve);
        });
        this.lock = lock;
      }
      await new Promise<void>((resolve, reject) => {
        const probe = createConnection(this.path);
        probe.setTimeout(500, () => probe.destroy(new Error("Could not establish Mod socket ownership")));
        probe.once("connect", () => {
          probe.destroy();
          reject(new Error("Mod socket already has a live owner"));
        });
        probe.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT" || err.code === "ECONNREFUSED") resolve();
          else reject(err);
        });
      });
      const stale = await lstat(this.path).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return undefined;
        throw err;
      });
      if (stale && !stale.isSocket()) throw new Error("Mod socket path is not a socket");
    }
    await rm(this.path, { force: true });
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.path, resolve);
    });
    await chmod(this.path, 0o600);
    this.inode = (await stat(this.path)).ino;
    this.watcher = setInterval(() => void this.checkOwnership(), OWNERSHIP_CHECK_MS);
    this.watcher.unref();
  }

  private async checkOwnership(): Promise<void> {
    const current = await stat(this.path).then((s) => s.ino, () => undefined);
    if (current === undefined || current === this.inode || this.displaced) return;
    this.displaced = true;
    clearInterval(this.watcher);
    this.onDisplaced();
  }

  waitForBuffered(timeoutMs: number): Promise<void> {
    if (this.received >= this.buffered) return Promise.resolve();
    return waitFor(this.bufferedWaiters, timeoutMs, undefined);
  }

  private countEvents(n: number): void {
    this.received += n;
    if (this.received < this.buffered) return;
    for (const done of this.bufferedWaiters.splice(0)) done();
  }

  waitForHello(timeoutMs: number, signal?: AbortSignal): Promise<Hello> {
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        clear();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        clear();
        reject(new Error(`Mod did not connect within ${timeoutMs}ms`));
      }, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      this.helloPromise.then(
        (hello) => {
          clear();
          resolve(hello);
        },
        reject,
      );
    });
  }

  send(command: Command): void {
    if (this.waiter) {
      const { resolve, timer } = this.waiter;
      this.waiter = undefined;
      clearTimeout(timer);
      resolve(command);
    } else {
      this.commands.push(command);
    }
  }

  answerPermission(requestId: string, decision: PermissionDecision): void {
    const waiting = this.answerWaiters.get(requestId);
    if (waiting) {
      this.answerWaiters.delete(requestId);
      clearTimeout(waiting.timer);
      waiting.resolve(decision);
    } else {
      if (!requestId.startsWith("hook:")) this.answers.set(requestId, decision);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.watcher);
    for (const done of this.bufferedWaiters.splice(0)) done();
    this.turnActive = false;
    for (const done of this.idleWaiters.splice(0)) done(true);
    for (const { resolve, timer } of this.answerWaiters.values()) {
      clearTimeout(timer);
      resolve(null);
    }
    this.answerWaiters.clear();
    this.waiter?.resolve(null);
    if (this.waiter) clearTimeout(this.waiter.timer);
    this.waiter = undefined;
    if (this.displaced) {
      this.server?.unref();
      this.lock?.close();
      return;
    }
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.lock?.close();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.helloed && req.url !== "/hello") return reply(res, 409);
      if (req.method === "POST" && req.url === "/hello") {
        const hello = await json(req) as Hello;
        if (this.sessionId !== undefined && hello.sessionId !== this.sessionId) return reply(res, 409);
        this.turnActive = hello.busy === true;
        if (!this.turnActive) for (const done of this.idleWaiters.splice(0)) done(true);
        this.buffered = hello.buffered ?? 0;
        this.received = 0;
        this.helloed = true;
        this.helloResolve(hello);
        return reply(res, 204);
      }
      if (req.method === "POST" && req.url === "/events") {
        const { events } = await json(req) as { events: ModEvent[] };
        for (const event of events) {
          this.trackTurn(event);
          this.onEvent(event);
        }
        this.countEvents(events.length);
        return reply(res, 204);
      }
      if (req.method === "GET" && req.url === "/poll") {
        const command = await this.nextCommand();
        return command ? reply(res, 200, command) : reply(res, 204);
      }
      if (req.method === "GET" && req.url?.startsWith("/permission?")) {
        const requestId = new URL(req.url, "http://adapter").searchParams.get("id") ?? "";
        const decision = await this.nextAnswer(requestId);
        return decision ? reply(res, 200, { decision }) : reply(res, 204);
      }
      if (this.externalHooks && req.method === "POST" && (req.url === "/hook/permission" || req.url === "/hook/mode")) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 512 * 1024) return reply(res, 413);
          chunks.push(chunk);
        }
        const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!this.sessionId || event.session_id !== this.sessionId) return reply(res, 403);
        if (req.url === "/hook/mode") {
          if (typeof event.permission_mode !== "string") return reply(res, 400);
          this.onEvent({ type: "mode", mode: event.permission_mode });
          return reply(res, 200, {});
        }
        if (event.hook_event_name !== "PermissionRequest" || typeof event.tool_name !== "string" ||
            !event.tool_input || typeof event.tool_input !== "object" || Array.isArray(event.tool_input)) return reply(res, 400);
        if (this.liveHooks.size >= 128) return reply(res, 503);
        const requestId = `hook:${randomUUID()}`;
        this.liveHooks.add(requestId);
        const decision = this.nextAnswer(requestId, 275_000);
        res.once("close", () => this.answerWaiters.get(requestId)?.resolve(null));
        this.onEvent({
          type: "permission_request", requestId, tool: event.tool_name,
          input: event.tool_input ?? {},
          ...(typeof event.tool_use_id === "string" ? { toolUseId: event.tool_use_id } : {}),
          ...(Array.isArray(event.permission_suggestions) ? { suggestions: event.permission_suggestions } : {}),
        });
        try {
          const decided = await decision;
          // 168: no answer in time, or the hook went away: Claude Code denies
          // it, so the Client's open request must be withdrawn too
          if (decided == null) this.onEvent({ type: "permission_closed", requestId });
          return reply(res, 200, { decision: decided ?? "reject" });
        } finally {
          clearTimeout(this.answerWaiters.get(requestId)?.timer);
          this.answerWaiters.delete(requestId);
          this.liveHooks.delete(requestId);
        }
      }
      reply(res, 404);
    } catch {
      reply(res, 400);
    }
  }

  private nextAnswer(requestId: string, timeout = this.pollWindowMs): Promise<PermissionDecision | null> {
    const ready = this.answers.get(requestId);
    if (ready) {
      this.answers.delete(requestId);
      return Promise.resolve(ready);
    }
    const previous = this.answerWaiters.get(requestId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.answerWaiters.delete(requestId);
        resolve(null);
      }, timeout);
      this.answerWaiters.set(requestId, { resolve, timer });
    });
  }

  private nextCommand(): Promise<Command | null> {
    const queued = this.commands.shift();
    if (queued) return Promise.resolve(queued);
    this.waiter?.resolve(null);
    if (this.waiter) clearTimeout(this.waiter.timer);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        resolve(null);
      }, this.pollWindowMs);
      this.waiter = { resolve, timer };
    });
  }
}

function reply(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
  } else {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }
}
