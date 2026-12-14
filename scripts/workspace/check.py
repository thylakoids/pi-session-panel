"""Offline disposable Pi/TUI + SDK Side + two Pi RPC workers. No user sessions or external API calls."""

import http.server
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time

P = pathlib.Path
root = P(__file__).resolve().parent
sandbox = tempfile.TemporaryDirectory(dir="/tmp", prefix="workspace-probe-")
work = P(sandbox.name)
agent = work / "agent"
agent.mkdir()
extensions = agent / "extensions"
extensions.mkdir()
# Loaded by ordinary RPC workers, not by the isolated (-ne) TUI.
(extensions / "panel.ts").write_text(
    "export { default } from " + json.dumps(str(root.parents[1] / "extension/index.ts")) + ";"
)
(extensions / "approval.ts").write_text(r"""
export default function(pi) {
    pi.on('before_agent_start', async (event, ctx) => {
        if (process.env.TMUX || process.env.TMUX_PANE) throw Error('Inherited tmux');
        if (!event.prompt.includes('CHECK_DIALOG')) return;
        const ok = await ctx.ui.confirm('Private operation', 'Permission required');
        if (ok) throw Error('Unexpected approval');
        const choice = await ctx.ui.select('Pick color', ['red', 'blue']);
        return {systemPrompt: event.systemPrompt + '\n' + 'ANSWER=' + ok + ':' + choice};
    });
}
""")
requests = []
held = threading.Event()
release = threading.Event()
gates = {key: threading.Event() for key in ("ALPHA", "BETA", "SIDE")}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(payload)
        messages = payload["messages"]
        last = messages[-1]
        content = str(last.get("content"))
        tag = "OK"
        if "WORKER_ALPHA" in content:
            tag = "ALPHA"
        elif "WORKER_BETA" in content:
            tag = "BETA"
        elif "FOLLOW_SIDE" in content:
            tag = "SIDE_SECOND"
        elif "SIDE_BLOCK" in content:
            tag = "SIDE"
        elif "MAIN_HELD" in content:
            tag = "MAIN_DONE"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def chunk(delta, stop=None):
            data = {
                "id": "fixture",
                "object": "chat.completion.chunk",
                "created": 1770000000,
                "model": "test",
                "choices": [{"index": 0, "delta": delta, "finish_reason": stop}],
            }
            self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
            self.wfile.flush()

        try:
            chunk({"role": "assistant", "content": "stream_"})
            if tag in gates:
                gates[tag].wait(20)
            if tag == "MAIN_DONE":
                held.set()
                release.wait(22)
            chunk({"content": tag})
            chunk({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except OSError:
            pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
(agent / "models.json").write_text(
    json.dumps(
        {
            "providers": {
                "localtest": {
                    "api": "openai-completions",
                    "apiKey": "dummy",
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                    "models": [
                        {
                            "id": "test",
                            "reasoning": True,
                            "contextWindow": 100000,
                            "maxTokens": 3000,
                        }
                    ],
                }
            }
        }
    )
)
base = [
    "pi",
    "--offline",
    "--tools",
    "read,ls",
    "--agent-dir",
    str(agent),
    "-ne",
    "-ns",
    "-np",
    "-nc",
    "--no-mcp",
    "--model",
    "localtest/test",
    "--thinking",
    "medium",
    "-e",
    str(root.parents[1] / "extension/index.ts"),
]
env = {
    k: v
    for k, v in os.environ.items()
    if k in ("HOME", "TMPDIR", "USER", "LANG", "PATH", "SHELL")
}
env.update(
    PI_CODING_AGENT_DIR=str(agent), HOME=str(work), PI_OFFLINE="1", NO_PROXY="127.0.0.1", WORKSPACE_PROBE="1", TERM="xterm-256color"
)
mode = sys.argv[1]
assert mode in ("fullscreen", "regular")
(agent / "settings.json").write_text(json.dumps({"tuiMode": mode, "defaultProvider": "localtest", "defaultModel": "test"}))


def tm(*args):
    return subprocess.check_output(
        ["tmux", "-f", "/dev/null", "-S", str(work / "sock"), *args], text=True
    ).rstrip()


def click(x, y):
    seq = f"\x1b[<0;{x};{y}M\x1b[<0;{x};{y}m"
    tm("send-keys", "-H", *[f"{b:02x}" for b in seq.encode()])


def screen():
    return tm("capture-pane", "-p")


def wait(test):
    for i in range(200):
        s = screen()
        if test(s):
            return s
        time.sleep(0.03)
    print(s, len(requests))
    raise TimeoutError("expected terminal state did not appear")


try:
    tm(
        "new-session",
        "-d",
        "-s",
        "test",
        "-x",
        "154",
        "-y",
        "32",
        "-c",
        str(work),
        "env",
        "-i",
        *[k + "=" + v for k, v in env.items()],
        *base,
        "-e",
        str(root.parents[2] / "pi-interactive-subagents/pi-extension/subagents/index.ts"),
    )
    tm("set-option", "-s", "extended-keys", "on")
    tm("set-option", "-s", "extended-keys-format", "csi-u")
    wait(lambda s: "auto" in s)
    tm("send-keys", "Right", "MAIN_HELD", "Enter")
    assert held.wait(4)
    tm("send-keys", "/sessions", "Enter")
    wait(lambda s: "Sessions" in s and "tab filter" in s)
    tm("send-keys", "Right")
    for i, tag in enumerate(("ALPHA", "BETA")):
        tm("send-keys", "/subagent worker WORKER_" + tag, "Enter")
        wait(lambda s: "Agents " + str(i+1) in s and "stream_" in s and len(requests) == i+2)
        tm("send-keys", "Left")
    def status_lines(s):
        return [line for line in s.splitlines() if "╭─ Subagents" in line or ("│ " in line and "worker" in line and "running" in line)]

    s = wait(lambda s: "Subagents · 2 running" in s and len(status_lines(s)) == 3)
    print("Main widget", *status_lines(s), sep="\n")
    if mode == "fullscreen":
        def click_status(offset):
            lines = screen().splitlines()
            y = next(i for i, line in enumerate(lines, 1) if "╭─ Subagents" in line)
            click(56, y + offset)

        click_status(1)
        wait(lambda s: "worker  1/2" in s and "Enter steer" in s)
        click_status(2)
        wait(lambda s: "worker-2  2/2" in s and "Enter steer" in s)
        click_status(0)
        wait(lambda s: "Enter chat" in s)
        tm("send-keys", "q", "Left")
        wait(lambda s: "Agents 2" not in s and "tab filter" in s)
        tm("send-keys", "q")
        wait(lambda s: "Sessions" not in s and "Subagents · 2 running" in s)
        click_status(1)
        wait(lambda s: "worker  1/2" in s and "Enter steer" in s)
        tm("send-keys", "Left", "Left")
        wait(lambda s: "tab filter" in s)
        tm("send-keys", "Right")
        print("PASS Main widget opens the clicked task or list with and without sidebars")
    tm("send-keys", "/side SIDE_BLOCK", "Enter")
    wait(lambda s: "stream_" in s and len(requests) == 4)
    side = requests[-1]
    assert all(not g.is_set() for g in gates.values()) and not release.is_set()
    print("Concurrent streams: 4")
    assert "Side conversation begins here" in str(
        side["messages"]
    ) and "MAIN_HELD" in str(side["messages"])
    assert {t["function"]["name"] for t in side["tools"]} == {"read", "ls"}
    assert all("MAIN_HELD" not in str(p["messages"]) for p in requests[1:3])
    wait(lambda s: "Side chat" in s and "Sessions" in s and "Esc stop" in s)
    click(74, 10)
    wait(lambda s: "Ctrl+/ side" in s and "← sessions" in s)
    click(8, 5)
    wait(lambda s: "tab filter" in s and "❯" in s.splitlines()[4])
    click(8, 6)
    time.sleep(0.12)
    assert "tab filter" in screen(), "current-session click returned focus to Main"
    click(153, 1)
    wait(lambda s: "Side chat" in s and "Esc stop" in s and "← sessions" in s)
    click(153, 1)
    wait(lambda s: "Side chat" not in s and "Sessions" in s)
    print("PASS current session keeps list focus, right pane focuses before hiding")
    wait(lambda s: "Side working" in s)
    gates["SIDE"].set()
    tm("send-keys", "Right", "/side", "Enter")
    wait(lambda s: "stream_SIDE" in s and "Ctrl+/ main" in s)
    tm("send-keys", "FOLLOW_SIDE", "Enter")
    wait(lambda s: "stream_SIDE_SECOND" in s and "Ctrl+/ main" in s)
    assert "stream_SIDE" in str(requests[-1]["messages"])
    tm("send-keys", "right-draft")
    wait(lambda s: "right-draft" in s)
    tm("send-keys", "Escape")
    time.sleep(0.12)
    assert "Ctrl+/ main" in screen()
    tm("send-keys", "-H", "1f")
    wait(lambda s: "Ctrl+/ side" in s)
    tm("send-keys", "Right", "main-draft")
    s = wait(lambda s: "main-draft" in s and "right-draft" in s)
    if mode == "fullscreen":
        click_status(2)
        wait(lambda s: "worker-2  2/2" in s and "Enter steer" in s and "main-draft" in s)
        tm("send-keys", "Tab")
        wait(lambda s: "right-draft" in s and "Ctrl+/ main" in s)
        tm("send-keys", "-H", "1f")
        wait(lambda s: "main-draft" in s and "Ctrl+/ side" in s)
        print("PASS widget jump from Side keeps both drafts")
    assert tm("list-panes", "-a", "-F", "#{pane_id}").count("%") == 1
    print(s[:900])
    assert not release.is_set()
    gates["BETA"].set()
    wait(lambda s: "Subagents · 1 running" in s and len(status_lines(s)) == 2)
    gates["ALPHA"].set()
    wait(lambda s: "╭─ Subagents" not in s and "right-draft" in s and "main-draft" in s)
    release.set()
    wait(lambda s: all("stream_" + n in str(requests[-1]["messages"]) for n in ("ALPHA", "BETA")))
    out = json.dumps(requests[-1]["messages"])
    assert "Side conversation begins here" not in out and "SIDE_BLOCK" not in out
    assert out.count("stream_ALPHA") == out.count("stream_BETA") == 1
    print("independent finish, exactly once")
    tm("resize-window", "-x", "81", "-y", "23")
    wait(lambda s: "Sessions" not in s and "main-draft" in s and "right-draft" not in s)
    tm("resize-window", "-x", "160", "-y", "32")
    wait(lambda s: "main-draft" in s and "right-draft" in s)
    tm("send-keys", "C-/")
    wait(lambda s: "Ctrl+/ main" in s)
    tm("send-keys", "Z")
    wait(lambda s: "right-draftZ" in s)
    click(159, 1)
    wait(lambda s: "Side chat" not in s and "main-draft" in s and "Sessions" in s)
    tm("send-keys", "C-u", "Left")
    wait(lambda s: "tab filter" in s)
    tm("send-keys", "Escape")
    time.sleep(0.12)
    assert "tab filter" in screen()
    tm("send-keys", "q")
    wait(lambda s: "Sessions" not in s and "Side chat" not in s)
    tm("send-keys", "/side", "Enter")
    wait(lambda s: "right-draftZ" in s)
    tm("send-keys", "-H", "1f")
    wait(lambda s: "Ctrl+/ side" in s)
    tm("send-keys", "/side new FRESH_BRANCH", "Enter")
    wait(lambda s: "Start a new Side?" in s)
    tm("send-keys", "Escape")
    wait(lambda s: "Start a new Side?" not in s and "right-draftZ" in s)
    tm("send-keys", "/side new FRESH_BRANCH", "Enter")
    wait(lambda s: "Start a new Side?" in s)
    tm("send-keys", "Enter")
    wait(lambda s: "FRESH_BRANCH" in s and "Ctrl+/ main" in s and "right-draftZ" not in s and "FRESH_BRANCH" in str(requests[-1]["messages"]))
    fresh = str(requests[-1]["messages"])
    assert "MAIN_DONE" in fresh and "FOLLOW_SIDE" not in fresh and "SIDE_BLOCK" not in fresh
    print("PASS fork from current Main, cancel preserves draft")
    tm("send-keys", "TEMP_DRAFT")
    wait(lambda s: "Ctrl+C clear" in s and "TEMP_DRAFT" in s)
    tm("send-keys", "C-c")
    wait(lambda s: "Ctrl+D hide" in s and "TEMP_DRAFT" not in s)
    tm("send-keys", "C-d")
    wait(lambda s: "Side chat" not in s)
    tm("send-keys", "C-d")
    tm("send-keys", "/side", "Enter")
    wait(lambda s: "FRESH_BRANCH" in s and "Ctrl+D hide" in s)
    tm("send-keys", "C-/")
    wait(lambda s: "Ctrl+/ side" in s)
    tm("send-keys", "/side clear", "Enter")
    wait(lambda s: "Clear Side chat?" in s)
    tm("send-keys", "Escape")
    wait(lambda s: "Clear Side chat?" not in s and "FRESH_BRANCH" in s)
    tm("send-keys", "/side clear", "Enter")
    wait(lambda s: "Clear Side chat?" in s)
    tm("send-keys", "Enter")
    wait(lambda s: "Side chat" not in s)
    print("PASS hide preserves Side, clear requires confirmation")
    tm("send-keys", "/side new", "Enter")
    wait(lambda s: "Ask about" in s and "SIDE_SECOND" not in s)
    wait(lambda s: "MAIN_DONE" in s)
    tm("send-keys", "-H", "1f")
    wait(lambda s: "Ctrl+/ side" in s)
    tm("send-keys", "AFTER_FORK", "Enter")
    wait(lambda s: "AFTER_FORK" in str(requests[-1]["messages"]) and "stream_OK" in s)
    tm("send-keys", "-H", "1f")
    wait(lambda s: "Ctrl+/ main" in s)
    gates["SIDE"].clear()
    tm("send-keys", "SIDE_BLOCK", "Enter")
    wait(lambda s: "stream_" in s and "Esc stop" in s and "Side chat" in s)
    wait(lambda s: "SIDE_BLOCK" in str(requests[-1]["messages"]))
    assert "AFTER_FORK" not in str(requests[-1]["messages"])
    tm("send-keys", "Left")
    wait(lambda s: "Ctrl+/ side" in s)
    tm("send-keys", "Left")
    wait(lambda s: "Working  1" in s and "● Side" in s)
    tm("send-keys", "x")
    wait(lambda s: "Esc stop" in s)
    tm("send-keys", "Escape")
    wait(lambda s: "Stopped" in s and "Idle  1" in s)
    assert tm("list-panes", "-a", "-F", "#{pane_id}").count("%") == 1
    tm("send-keys", "Left", "/subagent worker CHECK_DIALOG", "Enter")
    wait(lambda s: "Private operation" in s and "Enter to answer" in s and "Waiting for you" in s)
    tm("send-keys", "C-/")
    wait(lambda s: "Ctrl+/ agents" in s)
    tm("send-keys", "/side clear", "Enter")
    wait(lambda s: "Clear Side chat?" in s)
    tm("send-keys", "Enter")
    wait(lambda s: "Clear Side chat?" not in s and "Private operation" in s and "Ctrl+/ agents" in s)
    tm("send-keys", "C-/")
    wait(lambda s: "Enter to answer" in s)
    tm("send-keys", "Enter")
    wait(lambda s: "❯ Deny" in s and "Allow" in s and "Permission required" in s)
    tm("send-keys", "Enter")
    wait(lambda s: "Pick color" in s and "Enter to answer" in s)
    tm("send-keys", "Enter", "Down")
    wait(lambda s: "❯ blue" in s and "red" in s)
    tm("send-keys", "Enter")
    wait(lambda s: "Enter resume" in s)
    assert any("ANSWER=false:blue" in str(p["messages"]) for p in requests)
    gates["ALPHA"].clear()
    tm("send-keys", "WORKER_ALPHA", "Enter")
    wait(lambda s: "Enter steer" in s and "WORKER_ALPHA" in s)
    tm("send-keys", "C-c")
    wait(lambda s: "Stop agent?" in s)
    tm("send-keys", "C-c")
    wait(lambda s: "Enter resumes interrupted" in s)
    gates["ALPHA"].set()
    tm("send-keys", "WORKER_ALPHA", "Enter")
    wait(lambda s: "stream_ALPHA" in s and "Enter resume ·" in s)
    assert len(list((agent / "session-panel/registry").glob("*/record.json"))) == 1
    print("PASS dialog, resume, registry isolation")
    print("PASS layout, isolation, hidden completion, reset and independent stop", mode)

    # Interrupt a remote Main with its Side focused. An injected Escape would stop Side.
    release.clear()
    held.clear()
    gates["SIDE"].clear()
    remote_file = work / "remote.jsonl"
    remote_file.write_text("".join(json.dumps(entry) + "\n" for entry in [
        {"type": "session", "version": 3, "id": "remote", "timestamp": "2026-01-01T00:00:00Z", "cwd": str(work)},
        {"type": "session_info", "id": "title", "parentId": None, "name": "Remote target"},
    ]))
    target = tm("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "remote", "-x", "140", "-y", "32",
                "-c", str(work), "env", "-i", *[k + "=" + v for k, v in env.items()], *base, "--session", str(remote_file))

    def remote():
        return tm("capture-pane", "-p", "-t", target)

    def target_record():
        for path in (agent / "session-panel/registry").glob("*/record.json"):
            record = json.loads(path.read_text())
            if record.get("sessionFile") == str(remote_file):
                return record
        return {}

    wait(lambda _: "auto" in remote())
    tm("send-keys", "-t", target, "MAIN_HELD_REMOTE", "Enter")
    assert held.wait(4)
    tm("send-keys", "-t", target, "/side SIDE_BLOCK", "Enter")
    wait(lambda _: "Esc stop" in remote() and target_record().get("mainRun"))
    before = target_record()
    tm("send-keys", "-t", "test:", "C-/", "Left")
    wait(lambda _: all(token in tm("capture-pane", "-p", "-t", "test:") for token in ("tab filter", "Remote target")))
    tm("send-keys", "-t", "test:", "Home", "x")
    wait(lambda _: target_record().get("background") == "Side")
    assert target_record()["workingSince"] == before["workingSince"]
    assert "Esc stop" in remote() and "Stopped" not in remote()
    gates["SIDE"].set()
    wait(lambda _: "stream_SIDE" in remote() and target_record().get("state") == "idle")
    print("PASS remote interrupt stops only the selected Main turn", mode)
finally:
    release.set()
    for g in gates.values():
        g.set()
    subprocess.run(["tmux", "-S", str(work / "sock"), "kill-server"], check=False)
    server.shutdown()
    server.server_close()
    sandbox.cleanup()
