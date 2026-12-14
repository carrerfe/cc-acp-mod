const { request } = require("node:http");
const { join } = require("node:path");

async function main() {
  if (!process.env.CC_ACP_MOD_CONTROL_SOCKET) return;
  let body = "";
  for await (const chunk of process.stdin) {
    body += chunk;
    if (body.length > 512 * 1024) throw Error("Hook input too large");
  }
  const event = JSON.parse(body);
  if (!/^[a-f0-9-]{36}$/.test(event.session_id)) throw Error("Invalid Claude session");
  const permission = event.hook_event_name === "PermissionRequest";
  if (permission && event.tool_name === "AskUserQuestion") return;
  if (!permission && (event.hook_event_name !== "PostToolUse" ||
      event.tool_name !== "Read" || event.tool_input?.file_path !== process.env.CC_ACP_PROBE_FILE)) return;
  const decision = await new Promise((resolve, reject) => {
    const req = request({
      socketPath: join(process.env.CC_ACP_SOCKET_DIR, `${event.session_id}.sock`),
      path: permission ? "/hook/permission" : "/hook/mode",
      method: "POST",
      headers: { "content-type": "application/json" },
      timeout: permission ? 280_000 : 2_000,
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > 1024) req.destroy(Error("Invalid adapter response"));
      });
      res.on("error", reject);
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(Error("Adapter hook unavailable"));
        try { resolve(JSON.parse(text).decision); } catch (error) { reject(error); }
      });
    });
    req.on("timeout", () => req.destroy(Error("Client permission timed out")));
    req.on("error", reject);
    req.end(body);
  });
  if (permission) {
    const result = decision === "allow_once" || decision === "allow_with_updates"
      ? { behavior: "allow" }
      : { behavior: "deny", message: "Denied by the ACP client" };
    if (decision === "allow_with_updates" && Array.isArray(event.permission_suggestions)) {
      result.updatedPermissions = event.permission_suggestions;
    }
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: result } }));
  }
}

main().catch(() => {
  console.error("Adapter hook unavailable; permission was not granted.");
  process.exitCode = 2;
});
