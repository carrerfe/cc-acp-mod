import { chmod } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";

export class FakeProvider {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly owner = "test-owner";
  running = false;
  claimed = false;
  generation = 0;
  relayURL?: string;
  private server?: Server;

  async listen(path: string): Promise<void> {
    this.server = createServer(async (req, res) => {
      const rpc = await json(req) as { id: string; method: string; params: Record<string, unknown> };
      this.calls.push(rpc);
      const send = (response: object) => res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...response }));
      const error = (code: number) => send({ error: { code } });
      if (req.method !== "POST" || req.url !== "/rpc" || req.headers.authorization !== `Bearer ${this.owner}`) return error(-32005);
      if (rpc.params.version !== 1 || !rpc.params.requestId) return error(-32004);
      if (rpc.method === "host/claim") {
        if (this.claimed) return error(-32001);
        this.claimed = true;
        this.generation++;
        return send({ result: {
          version: 1, generation: this.generation, state: this.running ? "running" : "absent",
          hostId: this.running ? "instance-1" : undefined, mcpConfigured: false, relayURL: this.relayURL,
        } });
      }
      if (!this.claimed || rpc.params.generation !== this.generation) return error(-32002);
      switch (rpc.method) {
        case "host/start":
          this.running = true;
          return send({ result: { hostId: "instance-1" } });
        case "host/status":
          return send({ result: { state: this.running ? "running" : "exited" } });
        case "host/write":
        case "host/stop":
          if (!this.running || rpc.params.hostId !== "instance-1") return error(-32002);
          if (rpc.method === "host/stop") this.running = false;
          break;
        case "host/release":
          this.claimed = false;
          break;
        case "host/mcp":
          break;
        default:
          return error(-32601);
      }
      send({ result: {} });
    });
    await new Promise<void>((resolve, reject) => this.server!.once("error", reject).listen(path, resolve));
    await chmod(path, 0o600);
  }

  async close(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
}
