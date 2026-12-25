// Free stand-in for a coding agent (ACP over stdin/stdout). A prompt with "ticks=20" answers one line a second,
// 20 times, and keeps a child process alive meanwhile, like a real turn. Everything is noted in $AGENT_LOG.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

const log = (text) => fs.appendFileSync(process.env.AGENT_LOG ?? "/tmp/agent.log", `${Date.now()} ${process.pid} ${text}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const models = { currentModelId: "slow", availableModels: [{ modelId: "slow", name: "Slow" }] };
log("start");
process.on("exit", () => log("exit"));
process.stdin.on("end", () => process.exit(0));
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  const answer = (result) => send({ id, result });
  if (method === "initialize") return answer({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  if (method === "session/new") return answer({ sessionId: randomUUID(), models });
  if (method === "session/load") return answer({ models });
  if (method !== "session/prompt") return answer({});
  const text = params.prompt.map((part) => part.text ?? "").join(" ");
  const ticks = Number(/ticks=(\d+)/.exec(text)?.[1] ?? 0);
  log(`prompt ${ticks}`);
  const child = spawn("sleep", ["3600"], { stdio: "ignore" });
  for (let n = 1; n <= ticks; n += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const content = { type: "text", text: `tick ${n}\n\n` };
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content } } });
    log(`tick ${n}`);
  }
  child.kill();
  log("done");
  answer({ stopReason: "end_turn" });
});
