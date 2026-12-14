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


def session_file(name):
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
    return file


def spawn(name):
    file = session_file(name)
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


def click_row(p, dest):
    y = next(i for i, line in enumerate(screen(p).splitlines(), 1) if dest in line.split("│")[0][:45])
    seq = f"\x1b[<0;9;{y}M\x1b[<0;9;{y}m"

    tm("send-keys", "-t", p, "-H", *[f"{b:02x}" for b in seq.encode()])


def jump(source, dest, *, from_main=False, update=None):
    p = panes[source]
    hint = "← sessions" if from_main else "tab filter"
    wait(lambda: hint in screen(p) and dest in order(p))
    if from_main:
        click_row(p, dest)
        wait(lambda: "❯ ○ " + dest in screen(p))
        assert tm("list-clients", "-F", "#{pane_id}") == p
    if update:
        update()
    click_row(p, dest)
    wait(lambda: tm("list-clients", "-F", "#{pane_id}") == panes[dest])
    wait(lambda: "❯ ● " + dest in screen(panes[dest]) and "tab filter" in screen(panes[dest]))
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
    session_file("Archive")
    panes = {name: spawn(name) for name in ["Alpha", "Bravo", "Charlie"]}
    client = subprocess.Popen(
        [*cmd, "-C", "attach-session", "-t", "Alpha"],
        env=env,
        cwd=d,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
    )
    wait(lambda: tm("list-clients", "-F", "#{pane_id}") == panes["Alpha"])
    # Bravo starts with no Sessions panel. Charlie has one open with focus in Main.
    for pane in [panes["Alpha"], panes["Charlie"]]:
        tm("send-keys", "-t", pane, "Left")
        wait(lambda: "tab filter" in screen(pane))
        tm("send-keys", "-t", pane, "Right")
        wait(lambda: "← sessions" in screen(pane))
    expected = ["Charlie", "Bravo", "Alpha"]
    jump("Alpha", "Bravo", from_main=True)
    assert order(panes["Bravo"]) == expected
    jump("Bravo", "Charlie")
    jump("Charlie", "Alpha")
    assert all(order(p) == expected for p in panes.values())
    jump("Alpha", "Charlie", update=refresh_alpha)
    expected = ["Alpha", "Charlie", "Bravo"]
    assert order(panes["Charlie"]) == expected, "the first view after switching must refresh before the next poll"
    wait(lambda: all(order(p) == expected for p in panes.values()))
    # Keyboard navigation still goes to Main, including when the target was focused in Sessions.
    tm("send-keys", "-t", panes["Charlie"], "Home")
    wait(lambda: "❯ ○ Alpha" in screen(panes["Charlie"]))
    tm("send-keys", "-t", panes["Charlie"], "Enter")
    wait(lambda: tm("list-clients", "-F", "#{pane_id}") == panes["Alpha"])
    wait(lambda: "← sessions" in screen(panes["Alpha"]))
    print("PASS live mouse order, Sessions focus and keyboard handoff", mode)

    # In-place resume replaces the extension and must restore real keyboard focus.
    p = panes["Alpha"]
    tm("send-keys", "-t", p, "Left")
    wait(lambda: "tab filter" in screen(p) and "· Archive" in screen(p))
    click_row(p, "Archive")
    wait(lambda: "Sample Archive" in screen(p) and "❯ ● Archive" in screen(p))
    tm("send-keys", "-t", p, "Right")
    wait(lambda: "← sessions" in screen(p))
    print("PASS in-place Closed resume and Right to Main", mode)

    # A Main draft forces a parallel resume. The new Pi must also focus its list.
    tm("send-keys", "-t", p, "keep-draft")
    wait(lambda: "keep-draft" in screen(p) and "· Alpha" in screen(p))
    click_row(p, "Alpha")
    wait(lambda: "❯ · Alpha" in screen(p))
    click_row(p, "Alpha")
    wait(lambda: tm("list-clients", "-F", "#{pane_id}") != p)
    target = tm("list-clients", "-F", "#{pane_id}")
    wait(lambda: "Sample Alpha" in screen(target) and "❯ ● Alpha" in screen(target))
    assert "keep-draft" in screen(p)
    print("PASS parallel Closed resume with original Main draft intact", mode)
finally:
    subprocess.run([*cmd, "kill-server"], env=env, check=False)
    if "client" in globals():
        client.wait(timeout=3)
    workspace.cleanup()
