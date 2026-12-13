// P0 fixture only: no TUI, no active user configuration, no terminal multiplexing.
import { spawn } from "node:child_process";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
export default function (pi: any) {
  if (process.env.WORKSPACE_PROBE !== "1") return;
  const workers = new Map();
  pi.registerCommand("pair", {
    handler: async (_, ctx) => {
      for (const name of ["ALPHA", "BETA"]) {
        const env = { ...process.env };
        delete env.TMUX;
        delete env.TMUX_PANE;
        const child = spawn(process.execPath, [
          process.argv[1],
          "--mode",
          "rpc",
          "--offline",
          "--agent-dir",
          getAgentDir(),
          "-ne",
          "-ns",
          "-np",
          "-nc",
          "--no-mcp",
          "--no-tools",
          "--model",
          "localtest/test",
          "--session",
          ctx.cwd + "/" + name + ".jsonl",
        ], { cwd: ctx.cwd, env, stdio: "pipe" });
        const state = {
          name,
          pid: child.pid,
          phase: "starting",
          text: "",
          stop: "",
        };
        workers.set(name, child);
        const update = () => pi.events.emit("p0:worker", { ...state });
        update();
        child.stderr.on(
          "data",
          (chunk) => appendFileSync(ctx.cwd + "/worker.err", chunk),
        );
        let buffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (s) => {
          buffer += s;
          let i;
          while ((i = buffer.indexOf("\n")) >= 0) {
            const e = JSON.parse(buffer.slice(0, i));
            buffer = buffer.slice(i + 1);
            if (e.type === "agent_start") {
              state.phase = "running";
            } else if (
              e.type === "message_update" &&
              e.assistantMessageEvent.type === "text_delta"
            ) state.text += e.assistantMessageEvent.delta;
            else if (
              e.type === "message_end" && e.message.role === "assistant"
            ) state.stop = e.message.stopReason;
            else if (e.type === "agent_settled") {
              state.phase = !e.aborted && state.stop === "stop"
                ? "settled"
                : "error";
              child.stdin.end();
            } else continue;
            update();
          }
        });
        child.on("close", (code) => {
          workers.delete(name);
          state.phase = code === 0 && state.phase === "settled"
            ? "done"
            : "error";
          update();
          if (state.phase === "done") {
            pi.sendMessage({
              customType: "p0-result",
              content: "RESULT:" + state.text,
              display: true,
            }, { triggerTurn: true, deliverAs: "steer" });
          }
        });
        child.stdin.write(
          JSON.stringify({
            type: "prompt",
            id: name,
            message: "WORKER_" + name,
          }) + "\n",
        );
      }
    },
  });
  pi.on("session_shutdown", () => {
    for (const w of workers.values()) w.stdin.end();
  });
}
