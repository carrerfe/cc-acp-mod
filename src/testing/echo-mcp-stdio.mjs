import { createInterface } from "node:readline";

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  let result = { via: "stdio", method: msg.method };
  if (msg.method === "initialize") {
    result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } };
  } else if (msg.method === "tools/list") {
    result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
  } else if (msg.method === "tools/call") {
    result = { content: [{ type: "text", text: msg.params.arguments.text }], pid: process.pid };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
});
