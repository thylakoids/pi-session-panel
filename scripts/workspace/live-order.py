"""Click between independent, already open Pi workspaces on a disposable tmux server."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[2]
mode = sys.argv[1]
assert mode in ("regular", "fullscreen")
workspace = tempfile.TemporaryDirectory(dir="/tmp", prefix="pi-live-order-")
d = Path(workspace.name)
agent = d / "agent"
agent.mkdir()
(agent / "settings.json").write_text(
    json.dumps({"tuiMode": mode, "defaultProvider": "localtest", "defaultModel": "test"})
)
(agent / "models.json").write_text(
    json.dumps(
        {
            "providers": {
                "localtest": {
                    "api": "openai-completions",
                    "apiKey": "dummy",
                    "baseUrl": "http://127.0.0.1:1/v1",
                    "models": [{"id": "test"}],
                }
            }
        }
    )
)
env = dict(
    PATH=os.environ["PATH"],
    HOME=str(d),
    PI_CODING_AGENT_DIR=str(agent),
    PI_OFFLINE="1",
    TERM="xterm-256color",
)
cmd = ["tmux", "-f", "/dev/null", "-S", str(d / "sock")]


def tm(*args):
    return subprocess.check_output([*cmd, *args], env=env, cwd=d, text=True).rstrip()


def wait(fn):
    for _ in range(150):
        if fn():
            return
        time.sleep(0.03)
    raise AssertionError("Timed out waiting for pane state")


def screen(pane):
    return tm("capture-pane", "-p", "-t", pane)


def spawn(name):
    file = d / (name + ".jsonl")
    file.write_text(
        "".join(
            json.dumps(entry) + "\n"
            for entry in [
                dict(
                    type="session",
                    version=3,
                    id=name,
                    timestamp="2026-01-01T00:00:00Z",
                    cwd=str(d),
                ),
                dict(
                    type="message",
                    id="u",
                    parentId=None,
                    message=dict(role="user", content="Sample " + name, timestamp=123456789),
                ),
                dict(type="session_info", id="n", parentId="u", name=name),
            ]
        )
    )
    pane = tm(
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-s",
        name,
        "-x",
        "238",
        "-y",
        "57",
        "-c",
        str(d),
        "pi",
        "--offline",
        "-ne",
        "-ns",
        "-np",
        "-nc",
        "--no-mcp",
        "--no-tools",
        "--model",
        "localtest/test",
        "-e",
        str(root / "extension/index.ts"),
        "--session-dir",
        str(d),
        "--session",
        str(file),
    )
    wait(lambda: "Sample " + name in screen(pane) and "auto" in screen(pane))
    return pane


def order(pane):
    return [
        name for line in screen(pane).splitlines() for name in panes if name in line.split("│")[0][:45]
    ]


def jump(source, dest, *, update=None):
    p = panes[source]
    wait(lambda: "← sessions" in screen(p) and dest in order(p))
    y = next(i for i, line in enumerate(screen(p).splitlines(), 1) if dest in line.split("│")[0][:45])
    seq = f"\x1b[<0;9;{y}M\x1b[<0;9;{y}m"

    def click():
        tm("send-keys", "-t", p, "-H", *[f"{b:02x}" for b in seq.encode()])

    click()
    wait(lambda: "❯ ○ " + dest in screen(p))
    assert tm("list-clients", "-F", "#{pane_id}") == p
    if update:
        update()
    click()
    wait(lambda: tm("list-clients", "-F", "#{pane_id}") == panes[dest])
    wait(lambda: "← sessions" in screen(panes[dest]))
    wait(lambda: any("● " + dest in line[:46] for line in screen(panes[dest]).splitlines()))
    print(source, "->", dest, order(panes[dest]))


def refresh_alpha():
    # A fresh timestamp arrives after the detached target's previous poll.
    # Simulate activity in Alpha while its user is leaving.
    for path in (agent / "session-panel/registry").glob("*/record.json"):
        record = json.loads(path.read_text())
        if record["pane"] == panes["Alpha"]:
            record["updatedAt"] = int(time.time() * 1000)
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(record))
            tmp.replace(path)
            return
    raise AssertionError("Missing Alpha registry record")


try:
    panes = {name: spawn(name) for name in ["Alpha", "Bravo", "Charlie"]}
    client = subprocess.Popen(
        [*cmd, "-C", "attach-session", "-t", "Alpha"],
        env=env,
        cwd=d,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
    )
    wait(lambda: tm("list-clients", "-F", "#{pane_id}") == panes["Alpha"])
    for pane in panes.values():
        tm("send-keys", "-t", pane, "Left")
        wait(lambda: "tab filter" in screen(pane))
        tm("send-keys", "-t", pane, "Right")
        wait(lambda: "← sessions" in screen(pane))
    expected = ["Charlie", "Bravo", "Alpha"]
    jump("Alpha", "Bravo")
    assert order(panes["Bravo"]) == expected
    jump("Bravo", "Charlie")
    jump("Charlie", "Alpha")
    assert all(order(p) == expected for p in panes.values())
    jump("Alpha", "Charlie", update=refresh_alpha)
    expected = ["Alpha", "Charlie", "Bravo"]
    assert order(panes["Charlie"]) == expected, "the first view after switching must refresh before the next poll"
    wait(lambda: all(order(p) == expected for p in panes.values()))
    print("PASS live mouse order", mode)
finally:
    subprocess.run([*cmd, "kill-server"], env=env, check=False)
    if "client" in globals():
        client.wait(timeout=3)
    workspace.cleanup()
