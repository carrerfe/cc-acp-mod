#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { serveAgent } from "./server.js";
import { ExternalBackend } from "./external-backend.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

if (process.argv.includes("--version")) {
  console.log(version);
  process.exit(0);
}

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
const backend = process.env.CC_ACP_HOST_SOCKET
  ? new ExternalBackend(process.env.CC_ACP_HOST_SOCKET, process.env.CC_ACP_HOST_OWNER ?? "")
  : undefined;
delete process.env.CC_ACP_HOST_SOCKET;
delete process.env.CC_ACP_HOST_OWNER;
const server = serveAgent(stream, version, undefined, backend);
void server.closed.then(() => server.close()).finally(() => process.exit(0));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void server.close().finally(() => process.exit(0)));
}
