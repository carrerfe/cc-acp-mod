import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { chmod, unlink } from "node:fs/promises";
import { basename } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";

export const DISCONNECTED_MESSAGE = "Client disconnected: the MCP server is unavailable until a Client attaches to this session";

const JSONRPC_SERVER_ERROR = -32000;

type JsonRpc = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

interface Bridge {
  send(message: JsonRpc): Promise<JsonRpc | undefined>;
  close(reason: Error): void;
}

interface Endpoint {
  upstream: acp.McpServer | null;
  bridge?: Bridge;
  aborts: Set<AbortController>;
}

export interface HostMcpServer {
  type: "http";
  url: string;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "content-length", "host"]);
const FORWARDED_REQUEST_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];

function headerMap(headers: acp.HttpHeader[]): Record<string, string> {
  return Object.fromEntries(headers.map((h) => [h.name, h.value]));
}

function errorResponse(id: JsonRpc["id"], message: string): JsonRpc {
  return { jsonrpc: "2.0", id: id ?? null, error: { code: JSONRPC_SERVER_ERROR, message } };
}

class Pending {
  private readonly waiting = new Map<number | string, { resolve: (m: JsonRpc) => void; reject: (e: Error) => void }>();

  wait(id: number | string): Promise<JsonRpc> {
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  settle(message: JsonRpc): void {
    if (message.id === undefined || message.id === null || message.method) return;
    const entry = this.waiting.get(message.id);
    this.waiting.delete(message.id);
    entry?.resolve(message);
  }

  rejectAll(reason: Error): void {
    for (const entry of this.waiting.values()) entry.reject(reason);
    this.waiting.clear();
  }
}

abstract class BaseBridge implements Bridge {
  protected readonly pending = new Pending();
  protected closed?: Error;

  abstract send(message: JsonRpc): Promise<JsonRpc | undefined>;
  abstract close(reason: Error): void;

  protected fail(err: Error): void {
    this.closed ??= err;
    this.pending.rejectAll(this.closed);
  }

  protected expectReply(message: JsonRpc): Promise<JsonRpc> | undefined {
    return message.id !== undefined && message.id !== null && message.method ? this.pending.wait(message.id) : undefined;
  }
}

class StdioBridge extends BaseBridge {
  private readonly child;

  constructor(server: acp.McpServerStdio, private readonly cwd: string) {
    super();
    this.child = spawn(server.command, server.args, {
      env: { ...process.env, ...Object.fromEntries((server.env ?? []).map((e) => [e.name, e.value])) },
      stdio: ["pipe", "pipe", "ignore"],
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      try {
        const message = JSON.parse(line) as JsonRpc;
        if (typeof message.method !== "string") {
          this.pending.settle(message);
        } else if (message.id !== undefined) {
          this.answerRequest(message);
        }
      } catch {}
    });
    this.child.on("error", (err) => this.fail(err));
    this.child.on("exit", (code) => this.fail(new Error(`MCP server process exited (${code})`)));
    this.child.stdin.on("error", () => {});
  }

  private answerRequest({ id, method }: JsonRpc): void {
    // The HTTP-to-stdio adapter has no reverse request channel to Claude.
    const response = { jsonrpc: "2.0", id };
    const reply = method === "roots/list"
      ? { ...response, result: { roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }] } }
      : method === "ping"
        ? { ...response, result: {} }
        : { ...response, error: { code: -32601, message: "Method not found" } };
    this.child.stdin.write(`${JSON.stringify(reply)}\n`);
  }

  async send(message: JsonRpc): Promise<JsonRpc | undefined> {
    if (this.closed) throw this.closed;
    const reply = this.expectReply(message);
    if (message.method === "initialize") {
      // Advertise only client capabilities implemented on the stdio hop.
      message = { ...message, params: { ...message.params, capabilities: { roots: {} } } };
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return reply;
  }

  close(reason: Error): void {
    this.fail(reason);
    this.child.kill();
  }
}

class SseBridge extends BaseBridge {
  private readonly abort = new AbortController();
  private readonly endpoint: Promise<string>;

  constructor(private readonly server: acp.McpServerSse) {
    super();
    let resolveEndpoint!: (url: string) => void;
    let rejectEndpoint!: (err: Error) => void;
    this.endpoint = new Promise((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });
    this.endpoint.catch(() => {});
    void this.listen(resolveEndpoint).catch((err: Error) => {
      rejectEndpoint(err);
      this.fail(err);
    });
  }

  private async listen(onEndpoint: (url: string) => void): Promise<void> {
    const res = await fetch(this.server.url, {
      headers: { ...headerMap(this.server.headers), accept: "text/event-stream" },
      signal: this.abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE MCP server responded ${res.status}`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        const payload = data.join("\n");
        if (event === "endpoint") onEndpoint(new URL(payload, this.server.url).toString());
        else if (event === "message") {
          try {
            this.pending.settle(JSON.parse(payload) as JsonRpc);
          } catch {}
        }
      }
    }
    throw new Error("SSE MCP server closed its event stream");
  }

  async send(message: JsonRpc): Promise<JsonRpc | undefined> {
    const endpoint = await this.endpoint;
    if (this.closed) throw this.closed;
    const reply = this.expectReply(message);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { ...headerMap(this.server.headers), "content-type": "application/json" },
      body: JSON.stringify(message),
      signal: this.abort.signal,
    });
    if (!res.ok) {
      const err = new Error(`SSE MCP server rejected the message with ${res.status}`);
      if (message.id !== undefined && message.id !== null) this.pending.settle(errorResponse(message.id, err.message));
      else throw err;
    }
    return reply;
  }

  close(reason: Error): void {
    this.fail(reason);
    this.abort.abort();
  }
}

export class McpProxy {
  private server?: Server;
  private port = 0;
  private socket?: string;
  private readonly endpoints = new Map<string, Endpoint>();

  constructor(private readonly cwd: string) {}

  async start(port = 0, socket?: string): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      if (socket) server.listen(socket, resolve);
      else server.listen(port, "127.0.0.1", resolve);
    });
    this.server = server;
    this.socket = socket;
    if (socket) await chmod(socket, 0o600);
    this.port = socket ? 0 : (server.address() as { port: number }).port;
    return this.port;
  }

  register(sessionId: string, names: string[], relayURL = `http://127.0.0.1:${this.port}`): Record<string, HostMcpServer> {
    const config: Record<string, HostMcpServer> = Object.create(null);
    for (const name of names) {
      this.endpoints.set(key(sessionId, name), { upstream: null, aborts: new Set() });
      config[name] = { type: "http", url: `${relayURL}/${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}` };
    }
    return config;
  }

  detach(sessionId: string): void {
    this.setClient(sessionId, []);
  }

  setClient(sessionId: string, servers: acp.McpServer[]): void {
    const reason = new Error(DISCONNECTED_MESSAGE);
    for (const [k, endpoint] of this.endpoints) {
      if (!k.startsWith(`${encodeURIComponent(sessionId)}/`)) continue;
      const name = decodeURIComponent(k.slice(k.indexOf("/") + 1));
      endpoint.bridge?.close(reason);
      endpoint.bridge = undefined;
      for (const abort of endpoint.aborts) abort.abort(reason);
      endpoint.upstream = servers.find((s) => s.name === name) ?? null;
    }
  }

  unregister(sessionId: string): void {
    this.detach(sessionId);
    for (const k of [...this.endpoints.keys()]) if (k.startsWith(`${encodeURIComponent(sessionId)}/`)) this.endpoints.delete(k);
  }

  async close(): Promise<void> {
    for (const k of [...this.endpoints.keys()]) this.unregister(decodeURIComponent(k.slice(0, k.indexOf("/"))));
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (this.socket) await unlink(this.socket).catch(() => {});
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/([^/]+)\/([^/?]+)/.exec(req.url ?? "");
    const endpoint = match && this.endpoints.get(`${match[1]}/${match[2]}`);
    if (!endpoint) return void res.writeHead(404).end();
    try {
      await this.forward(endpoint, req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end((err as Error).message);
    }
  }

  private async forward(endpoint: Endpoint, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = req.method === "POST" ? await text(req) : undefined;
    const message = body ? (JSON.parse(body) as JsonRpc) : undefined;
    const upstream = endpoint.upstream;
    if (!upstream) return void replyDetached(res, message);
    if ("type" in upstream && upstream.type === "acp") {
      return void replyError(res, message, "ACP-transport MCP servers are not supported");
    }
    if ("type" in upstream && upstream.type === "http") return this.forwardHttp(endpoint, upstream, req, res, body);

    if (!message) return void res.writeHead(405).end();
    endpoint.bridge ??= "type" in upstream && upstream.type === "sse" ? new SseBridge(upstream) : new StdioBridge(upstream as acp.McpServerStdio, this.cwd);
    try {
      const reply = await endpoint.bridge.send(message);
      if (!reply) return void res.writeHead(202).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    } catch (err) {
      replyError(res, message, (err as Error).message);
    }
  }

  private async forwardHttp(
    endpoint: Endpoint,
    upstream: acp.McpServerHttp,
    req: IncomingMessage,
    res: ServerResponse,
    body: string | undefined,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    Object.assign(headers, headerMap(upstream.headers));

    const abort = new AbortController();
    endpoint.aborts.add(abort);
    res.on("close", () => abort.abort());
    try {
      const message = body ? (JSON.parse(body) as JsonRpc) : undefined;
      let upstreamRes: Response;
      try {
        upstreamRes = await fetch(upstream.url, { method: req.method, headers, body, signal: abort.signal });
      } catch (err) {
        if (endpoint.upstream !== upstream) return void replyDetached(res, message);
        throw err;
      }
      const out: Record<string, string> = {};
      upstreamRes.headers.forEach((value, name) => {
        if (!HOP_BY_HOP.has(name) && name !== "content-encoding") out[name] = value;
      });
      res.writeHead(upstreamRes.status, out);
      if (!upstreamRes.body) return void res.end();
      try {
        for await (const chunk of upstreamRes.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      } catch {}
      res.end();
    } finally {
      endpoint.aborts.delete(abort);
    }
  }
}

function key(sessionId: string, name: string): string {
  return `${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}`;
}

function replyError(res: ServerResponse, message: JsonRpc | undefined, text: string): void {
  if (message?.id === undefined || message.id === null) return void res.writeHead(503, { "content-type": "text/plain" }).end(text);
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(errorResponse(message.id, text)));
}

function replyDetached(res: ServerResponse, message: JsonRpc | undefined): void {
  if (res.headersSent) return void res.end();
  replyError(res, message, DISCONNECTED_MESSAGE);
}
