import { createInterface } from "node:readline";

let reverse;
let capabilities;
const send = (fields) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...fields })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (!msg.method) {
    if (!reverse || !reverse.ids.delete(msg.id)) return;
    reverse.responses.push(msg);
    if (!reverse.ids.size) {
      send({ id: reverse.callId, result: { capabilities, responses: reverse.responses } });
      reverse = undefined;
    }
    return;
  }
  let result = { via: "stdio", method: msg.method };
  if (msg.method === "initialize") {
    capabilities = msg.params.capabilities;
    result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } };
  } else if (msg.method === "tools/list") {
    result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
  } else if (msg.method === "tools/call") {
    if (msg.params.name === "reverse") {
      reverse = { callId: msg.id, ids: new Set([msg.id, "ping", "unknown"]), responses: [] };
      send({ method: "notifications/message" });
      send({ id: msg.id, method: "roots/list" });
      send({ id: "ping", method: "ping" });
      send({ id: "unknown", method: "sampling/createMessage" });
      return;
    }
    result = { content: [{ type: "text", text: msg.params.arguments.text }], pid: process.pid };
  }
  send({ id: msg.id, result });
});
