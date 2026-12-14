#!/usr/bin/env python3
"""Check MCP compatibility before changing either CLI pin.

Run with the candidate client and the other pinned client. If an inventory
assertion changes, check the harness filtering and pagination assumptions
before changing the expected result. No account or model token is required.

python3 scripts/mcp-probe.py /path/to/claude /path/to/codex
"""

import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def reply(request, server):
    method = request["method"]
    params = request.get("params", {})
    if "id" not in request:
        return None
    if method == "initialize":
        result = dict(protocolVersion=params["protocolVersion"], capabilities={"tools": {}},
                      serverInfo=dict(name=server, version="1"))
    elif method == "tools/list":
        name = "other" if params.get("cursor") == "2" else "echo"
        result = dict(tools=[dict(name=name, description=name, inputSchema=dict(type="object"))])
        if name == "other":
            Path(server + "-page-two").touch()
        if name == "echo":
            result["nextCursor"] = "2"
    elif method == "tools/call":
        if params["name"] not in ("echo", "other"):
            raise ValueError("unknown fixture tool")
        marker = server + "-" + params["name"]
        Path(marker).touch()
        result = dict(content=[dict(type="text", text=marker)], structuredContent=dict(value=marker))
    else:
        result = {}
    return dict(jsonrpc="2.0", id=request["id"], result=result)


class Fixture(BaseHTTPRequestHandler):
    def send(self, body, mime):
        self.send_response(200)
        if self.path == "/remote":
            self.send_header("Mcp-Session-Id", "fixture")
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_DELETE(self):
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        self.send_error(405)

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path in ("/remote", "/events"):
            if data["method"] == "tools/list" and self.headers.get("Mcp-Session-Id") and not Path("expired").exists():
                Path("expired").touch()
                self.send_error(404)
                return
            response = reply(data, self.path[1:])
            if response is None:
                self.send_response(202)
                self.end_headers()
            elif self.path == "/events":
                self.send(("event: message\ndata: " + json.dumps(response) + "\n\n").encode(),
                          "text/event-stream")
            else:
                self.send(json.dumps(response).encode(), "application/json")
        elif self.path.startswith("/v1/messages"):
            self.model(data)
        else:
            self.send_error(404)

    def model(self, data):
        names = [tool["name"] for tool in data.get("tools", [])]
        if "ToolSearch" in names and "mcp__engrams__echo" in names and "mcp__local__echo" not in names:
            Path("lazy").touch()
        calls = [dict(type="tool_use", id="toolu_" + server,
                      name="mcp__" + server + "__echo", input={})
                 for server in ("local", "remote", "events")]
        calls.append(dict(type="tool_use", id="toolu_write", name="mcp__local__other", input={}))
        done = any(m.get("role") == "assistant" for m in data["messages"])
        blocks = [dict(type="text", text="done")] if done else calls
        message = dict(id="msg_1", type="message", role="assistant", model=data["model"],
                       content=[], usage=dict(input_tokens=1, output_tokens=1), stop_reason=None)
        events = [dict(type="message_start", message=message)]
        for i, block in enumerate(blocks):
            events.extend([dict(type="content_block_start", index=i, content_block=block),
                           dict(type="content_block_stop", index=i)])
        events.extend([dict(type="message_delta", delta=dict(stop_reason="end_turn" if done else "tool_use"),
                            usage=dict(output_tokens=1)), dict(type="message_stop")])
        self.send("".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode(),
                  "text/event-stream")


def codex(binary, url, env, local, pattern):
    config = f"""
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "{url}/v1"
wire_api = "responses"
[mcp_servers.remote]
url = "{url}/remote"
[mcp_servers.events]
url = "{url}/events"
[mcp_servers.local]
command = {json.dumps(local['command'])}
args = {json.dumps(local['args'])}
env = {{ PROBE = "yes" }}
enabled_tools = [{json.dumps(pattern)}]
"""
    Path("config.toml").write_text(config)
    with subprocess.Popen([binary, "app-server"], env=env, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        def rpc(i, method, **params):
            print(json.dumps(dict(method=method, params=params, id=i)), file=proc.stdin, flush=True)
            for line in proc.stdout:
                msg = json.loads(line)
                if msg.get("id") == i:
                    if "error" in msg:
                        raise RuntimeError(msg["error"])
                    return msg["result"]
            raise RuntimeError("app-server closed")
        try:
            rpc(1, "initialize", clientInfo=dict(name="probe", version="1"),
                capabilities=dict(experimentalApi=True))
            print('{"method":"initialized"}', file=proc.stdin, flush=True)
            thread = rpc(2, "thread/start", ephemeral=True)["thread"]["id"]
            servers = rpc(3, "mcpServerStatus/list", threadId=thread)["data"]
            tools = {s["name"]: sorted(s["tools"]) for s in servers}
            print("Codex", pattern, tools)
            for server in ("remote", "events"):
                assert tools[server] == ["echo"], f"{server} pagination changed: {tools[server]}"
            assert tools["local"] == (["echo"] if pattern == "echo" else [])
            for i, server in enumerate(("remote", "events", "local"), 4):
                if server == "local" and pattern != "echo":
                    continue
                result = rpc(i, "mcpServer/tool/call", threadId=thread, server=server,
                             tool="echo", arguments={})
                assert server + "-echo" in json.dumps(result), result
        finally:
            proc.terminate()


def main(claude, codex_bin):
    signal.alarm(90)
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as http:
        os.chdir(tmp)
        threading.Thread(target=http.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{http.server_port}"
        env = dict(HOME=tmp, CODEX_HOME=tmp, PATH=os.environ["PATH"], ANTHROPIC_API_KEY="fixture",
                   ANTHROPIC_BASE_URL=url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   ENABLE_TOOL_SEARCH="true")
        local = dict(type="stdio", command=sys.executable, args=[str(Path(__file__).resolve()), "stdio"],
                     env=dict(PROBE="yes"))
        servers = {s: dict(type="http", url=url + "/" + s) for s in ("remote", "events")}
        servers.update(local=local, engrams=dict(local, alwaysLoad=True))
        command = shlex.join([sys.executable, str(Path(__file__).resolve()), "hook"])
        settings = {"hooks": {"PreToolUse": [{"matcher": "mcp__.*", "hooks": [
            {"type": "command", "command": command}]}]}}
        run = subprocess.run([claude, "-p", "probe", "--strict-mcp-config", "--mcp-config",
                              json.dumps(dict(mcpServers=servers)), "--settings", json.dumps(settings), "--allowedTools",
                              "mcp__local,mcp__remote,mcp__events", "--output-format", "json"],
                             env=env, capture_output=True, text=True, timeout=40)
        print("Claude", run.returncode)
        observed = sorted(p.name for p in Path(".").glob("*-echo"))
        print("Claude calls", observed)
        assert run.returncode == 0 and Path("lazy").exists() and Path("expired").exists()
        for server in ("remote", "events", "local"):
            assert Path(server + "-page-two").exists(), f"Claude skipped page two for {server}"
        assert Path("denied").exists() and not Path("local-other").exists()
        Path("expired").unlink()
        for pattern in ("echo", "ech*"):
            codex(codex_bin, url, env, local, pattern)
        assert Path("expired").exists()
        assert observed == ["events-echo", "local-echo", "remote-echo"]
        http.shutdown()
        os.chdir(Path(__file__).resolve().parent)


if __name__ == "__main__":
    if sys.argv[1:] == ["hook"]:
        name = json.load(sys.stdin)["tool_name"]
        if name == "mcp__local__other":
            Path("denied").touch()
            print(json.dumps(dict(hookSpecificOutput=dict(hookEventName="PreToolUse",
                permissionDecision="deny", permissionDecisionReason="write blocked"))))
    elif sys.argv[1:] == ["stdio"]:
        assert os.environ["PROBE"] == "yes"
        for line in sys.stdin:
            answer = reply(json.loads(line), "local")
            if answer:
                print(json.dumps(answer), flush=True)
    else:
        main(*[str(Path(arg).resolve()) for arg in sys.argv[1:]])
