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
    str(root / "probe.ts"),
]
env = {
    k: v
    for k, v in os.environ.items()
    if k in ("HOME", "TMPDIR", "USER", "LANG", "PATH", "SHELL")
}
env.update(
    PI_OFFLINE="1", NO_PROXY="127.0.0.1", WORKSPACE_PROBE="1", TERM="xterm-256color"
)
mode = sys.argv[1]
assert mode in ("fullscreen", "regular")
(agent / "settings.json").write_text(json.dumps({"tuiMode": mode}))


def tm(*args):
    return subprocess.check_output(
        ["tmux", "-f", "/dev/null", "-S", str(work / "sock"), *args], text=True
    ).strip()


def screen():
    return tm("capture-pane", "-p")


def wait(test):
    for i in range(120):
        s = screen()
        if test(s):
            return s
        time.sleep(0.03)
    print(s[:850], s[-680:])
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
        str(root / "workers.ts"),
    )
    wait(lambda s: "auto" in s)
    tm("send-keys", "MAIN_HELD", "Enter")
    assert held.wait(4)
    tm("send-keys", "/sessions", "Enter")
    wait(lambda s: "Sessions" in s and "tab filter" in s)
    tm("send-keys", "Right")
    tm("send-keys", "/pair", "Enter")
    wait(lambda s: "ALPHA running stream_" in s and "BETA running stream_" in s)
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
    wait(lambda s: "Side chat" in s and "Sessions" in s and "Ctrl+C stop" in s)
    tm("send-keys", "Escape")
    wait(lambda s: "Side chat" not in s and "Sessions" in s)
    gates["SIDE"].set()
    tm("send-keys", "Right")
    wait(lambda s: "stream_SIDE" in s and "Esc hide" in s)
    tm("send-keys", "FOLLOW_SIDE", "Enter")
    wait(lambda s: "stream_SIDE_SECOND" in s and "Esc hide" in s)
    assert "stream_SIDE" in str(requests[-1]["messages"])
    tm("send-keys", "right-draft")
    wait(lambda s: "right-draft" in s)
    tm("send-keys", "-H", "1b", "02")
    wait(lambda s: "→ side" in s)
    tm("send-keys", "main-draft")
    s = wait(lambda s: "main-draft" in s and "right-draft" in s)
    assert tm("list-panes", "-a", "-F", "#{pane_id}").count("%") == 1
    print(s[:900])
    assert not release.is_set()
    gates["BETA"].set()
    wait(lambda s: "BETA done stream_BETA" in s and "ALPHA running" in s)
    gates["ALPHA"].set()
    s = wait(
        lambda s: (
            "ALPHA done stream_ALPHA" in s
            and "BETA done stream_BETA" in s
            and "right-draft" in s
            and "main-draft" in s
        )
    )
    print("independent finish")
    release.set()
    wait(
        lambda s: (
            "MAIN_DONE" in s
            and all(
                "RESULT:stream_" + n in str(requests[-1]["messages"])
                for n in ("ALPHA", "BETA")
            )
        )
    )
    print("requests", len(requests))
    out = json.dumps(requests[-1]["messages"])
    print("received", out.count("RESULT:stream_ALPHA"), out.count("RESULT:stream_BETA"))
    assert (
        "Side conversation begins here" not in out
        and "FOLLOW_SIDE" not in out
        and "SIDE_BLOCK" not in out
        and "stream_SIDE" not in out
        and out.count("RESULT:stream_ALPHA") == out.count("RESULT:stream_BETA") == 1
    )
    tm("resize-window", "-x", "81", "-y", "23")
    wait(lambda s: "Sessions" not in s and "main-draft" in s and "right-draft" not in s)
    tm("resize-window", "-x", "160", "-y", "32")
    wait(lambda s: "main-draft" in s and "right-draft" in s)
    tm("send-keys", "-H", "1b", "02")
    time.sleep(0.12)
    tm("send-keys", "Z")
    wait(lambda s: "right-draftZ" in s)
    tm("send-keys", "Escape")
    wait(lambda s: "Side chat" not in s and "main-draft" in s and "Sessions" in s)
    tm("send-keys", "C-u", "Left")
    wait(lambda s: "tab filter" in s)
    tm("send-keys", "Escape")
    wait(lambda s: "Sessions" not in s and "Side chat" not in s)
    tm("send-keys", "Right")
    wait(lambda s: "right-draftZ" in s)
    tm("send-keys", "C-u", "C-d")
    wait(lambda s: "Discard?" in s)
    tm("send-keys", "C-d")
    wait(lambda s: "Side chat" not in s)
    tm("send-keys", "Right")
    wait(lambda s: "Ask about" in s and "SIDE_SECOND" not in s)
    wait(lambda s: "MAIN_DONE" in s)
    gates["SIDE"].clear()
    tm("send-keys", "SIDE_BLOCK", "Enter")
    wait(lambda s: "stream_" in s and "Ctrl+C stop" in s and "Side chat" in s)
    tm("send-keys", "Left")
    wait(lambda s: "→ side" in s)
    tm("send-keys", "Left")
    wait(lambda s: "Working  1" in s and "● Side" in s)
    tm("send-keys", "x")
    wait(lambda s: "Ctrl+C stop" in s)
    tm("send-keys", "C-c")
    wait(lambda s: "Stopped" in s and "Idle  1" in s)
    assert tm("list-panes", "-a", "-F", "#{pane_id}").count("%") == 1
    print("PASS layout, isolation, hidden completion, reset and independent stop", mode)
finally:
    release.set()
    for g in gates.values():
        g.set()
    subprocess.run(["tmux", "-S", str(work / "sock"), "kill-server"], check=False)
    server.shutdown()
    server.server_close()
    sandbox.cleanup()
