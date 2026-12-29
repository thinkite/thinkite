#!/usr/bin/env python3
"""Memory, processor time and start of thinkite and other agents while they do the same work. Linux only, nothing but Python needed.

    python3 conformance/memory.py [--repeats 5] [--sessions 1,5,10] [--long] [--cores 0,2] thinkite=PATH opencode=PATH jcode=PATH crush=PATH pi=PATH

One server of each kind works on several sessions at the same time, without an interface. pi has no server and gets a process
for each session. Every session has the five turns that jcode measures itself with (scripts/bench_workload_pss.py there):
run a command, read a file, search, sum up, say done. With `--long` it has thirty turns, which read files of 24 KB, run
commands and search, and the answers come in slowly, a few words at a time.

The model is a script in this file, so nothing leaves the computer. Tools, history and database are the real ones.
Memory is PSS, summed over the server and everything it has started: `worked` one second after the last answer, `rested`
half a minute after it. `anon` is the part of `rested` that is not a file such as the program itself.
`processor_s` is the processor time of the work, without the commands that a tool ran, and `idle_ms` what is used for doing
nothing, in milliseconds for each second. `step_ms` is the time from a tool call of the model to the next request, so it is the
tool and the agent around it.
Every number comes from a fresh server in fresh folders.
"""

import argparse
import base64
import http.client
import json
import os
import re
import shutil
import signal
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# What the user says, what the model does then, what has to come back from the tool, and what the model answers.
SHORT = [
    ("Use a tool to list the files in the current directory, then reply with just the number of entries.",
     ("run", "ls -A | grep -vc '^[.]crush$'"), "2", "2"),
    ("Read the first 20 lines of README.md with a tool and reply with its top-level title only.",
     ("read", "README.md"), "PSS fixture", "PSS fixture"),
    ("Search the repository for the string 'fn main' with a tool and reply with how many files matched.",
     ("search", "fn main"), "main.rs", "1"),
    ("In one sentence, summarize what you have learned about this repository so far.", None, None,
     "This project has a Rust entry point and a README."),
    ("Reply with exactly the word: done", None, None, "done"),
]
FILES = 10


def long_turns():
    for number in range(30):
        file, kind = f"part{number % FILES}.txt", number % 3
        said = f"Step {number}: " + "This part of the project looks fine, and here is why it does what it should. " * 20
        if kind == 0:
            yield f"Step {number}. Read {file} and tell me about it.", ("read", file), f"line 7 of {file}", said.strip()
        elif kind == 1:
            yield f"Step {number}. Look at the end of {file}.", ("run", f"tail -n 80 {file}"), f"of {file}", said.strip()
        else:
            yield f"Step {number}. Where is line 42 mentioned?", ("search", "line 42 of"), file, said.strip()


TURNS = SHORT
# How long the model thinks before each piece of an answer, and how many letters a piece has.
PACE, PIECE = 0, 10**6
# What every server is started with, to keep it on some of the cores.
BEFORE = []
CALL = re.compile(rb"(?:call|toolu)_[0-9a-f]{32}")


def tool(offered, action):
    """The same thing in the words of each agent, told by the tools it offers."""
    kind, what = action
    if "agentgrep" in offered:
        return {"run": ("bash", {"command": what, "intent": "Look."}), "read": ("read", {"file_path": what, "intent": "Read."}),
                "search": ("agentgrep", {"mode": "grep", "query": what, "intent": "Search."})}[kind]
    if "shell" in offered:
        return {"run": ("shell", {"command": what}), "read": ("read", {"path": what}), "search": ("grep", {"pattern": what})}[kind]
    if "view" in offered:
        return {"run": ("bash", {"command": what, "description": "Look"}), "read": ("view", {"file_path": what}),
                "search": ("grep", {"pattern": what})}[kind]
    # pi searches with the shell, unless it is told otherwise.
    return {"run": ("bash", {"command": what}), "read": ("read", {"path": what}),
            "search": ("bash", {"command": f"grep -rn '{what}' ."})}[kind]


def text(content):
    return content if isinstance(content, str) else json.dumps(content)


class Model(BaseHTTPRequestHandler):
    """Answers in the format of OpenAI or of Anthropic. It looks only at the conversation it is sent."""

    protocol_version = "HTTP/1.1"
    wrong = []
    asked = 0
    # When each call was sent, and the seconds until the request that brought its result.
    sent, steps = {}, []

    def reply(self, messages, offered):
        def turn_of(message):
            said = text(message.get("content")) if message["role"] == "user" else ""
            return max((n for n, turn in enumerate(TURNS) if turn[0] in said), default=None)

        # The last one, because the whole conversation is sent each time. A title is asked for without tools.
        at = next((i for i in range(len(messages) - 1, -1, -1) if turn_of(messages[i]) is not None), None)
        if at is None or not offered:
            return "Fixture review", None
        _, action, expected, answer = TURNS[turn_of(messages[at])]
        if action:
            results = [text(m["content"]) for m in messages[at + 1:]
                       if m["role"] == "tool" or "tool_result" in text(m.get("content"))]
            if not results:
                return None, tool(offered, action)
            if expected not in results[-1]:
                self.wrong.append(f"{action}: {results[-1][:300]}")
        return answer, None

    def do_POST(self):
        came = time.time()
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        calls = CALL.findall(raw)
        if calls and (sent := Model.sent.pop(calls[-1], None)):
            Model.steps.append(came - sent)
        body = json.loads(raw)
        Model.asked += 1
        offered = {(t.get("function") or t)["name"] for t in body.get("tools") or []}
        said, call = self.reply(body["messages"], offered)
        pieces = [said[i:i + PIECE] for i in range(0, len(said), PIECE)] if said else []
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            for part in (self.anthropic if self.path.endswith("/messages") else self.openai)(body, pieces, call):
                data = part.encode()
                if found := CALL.search(data):
                    Model.sent[found[0]] = time.time()
                self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                self.wfile.flush()
                if PACE:
                    time.sleep(PACE)
            self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def openai(self, body, pieces, call):
        chunk = lambda **more: "data: " + json.dumps(
            {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": "fake", **more}) + "\n\n"
        delta = lambda data, end=None: chunk(choices=[{"index": 0, "delta": data, "finish_reason": end}])
        if call:
            function = {"name": call[0], "arguments": json.dumps(call[1])}
            yield delta({"role": "assistant", "content": None, "tool_calls": [
                {"index": 0, "id": "call_" + uuid.uuid4().hex, "type": "function", "function": function}]})
        for piece in pieces:
            yield delta({"role": "assistant", "content": piece})
        yield (delta({}, "tool_calls" if call else "stop")
               + chunk(choices=[], usage={"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120})
               + "data: [DONE]\n\n")

    def anthropic(self, body, pieces, call):
        event = lambda kind, **data: f"event: {kind}\ndata: {json.dumps({'type': kind, **data})}\n\n"
        message = {"type": "message", "id": "msg_" + uuid.uuid4().hex, "role": "assistant", "model": body["model"],
                   "content": [], "usage": {"input_tokens": 100, "output_tokens": 1}}
        block = {"type": "text", "text": ""}
        deltas = [{"type": "text_delta", "text": piece} for piece in pieces]
        if call:
            block = {"type": "tool_use", "id": "toolu_" + uuid.uuid4().hex, "name": call[0], "input": {}}
            deltas = [{"type": "input_json_delta", "partial_json": json.dumps(call[1])}]
        yield event("message_start", message=message) + event("content_block_start", index=0, content_block=block)
        for delta in deltas:
            yield event("content_block_delta", index=0, delta=delta)
        yield (event("content_block_stop", index=0)
               + event("message_delta", delta={"stop_reason": "tool_use" if call else "end_turn"}, usage={"output_tokens": 20})
               + event("message_stop"))

    def log_message(self, *args):
        pass


def eventually(check, what, limit=60, pause=0.05):
    end, problem = time.time() + limit, None
    while time.time() < end:
        try:
            if found := check():
                return found
        except (OSError, ValueError, KeyError, RuntimeError) as error:
            problem = error
        time.sleep(pause)
    raise TimeoutError(f"waited for {what} ({problem})")


class Server:
    """One server in folders of its own. What it starts is found by a variable that children inherit."""

    def __init__(self, binary, model):
        self.root = Path(tempfile.mkdtemp(prefix="memory-"))
        self.mark = "MEMORY_TEST=" + uuid.uuid4().hex
        self.work = self.root / "work"
        for folder in ("work", "home", "tmp", "run"):
            (self.root / folder).mkdir()
        (self.work / "README.md").write_text("# PSS fixture\n")
        (self.work / "main.rs").write_text('fn main() { println!("Hello"); }\n')
        if TURNS is not SHORT:
            for number in range(FILES):
                name = f"part{number}.txt"
                (self.work / name).write_text("".join(f"line {n} of {name}, which says little\n" for n in range(620)))
        self.model = model
        # A copy, so that no other process shares its pages.
        self.binary = self.copy(Path(binary))
        name, value = self.mark.split("=")
        self.env = {"PATH": os.environ["PATH"], "LANG": "C.UTF-8", "SHELL": "/bin/sh", "HOME": str(self.root / "home"),
                    "TMPDIR": str(self.root / "tmp"), name: value}

    def copy(self, binary):
        return shutil.copy(binary, self.root / "program")

    def start(self, argv, is_up):
        self.output = open(self.root / "log", "ab")
        begun = time.time()
        self.child = subprocess.Popen(BEFORE + argv, cwd=self.work, env=self.env, stdin=subprocess.DEVNULL, stdout=self.output,
                                      stderr=self.output, start_new_session=True)
        eventually(is_up, "the server", pause=0.002)
        self.took = time.time() - begun

    def processes(self):
        for path in Path("/proc").glob("[0-9]*"):
            try:
                if self.mark.encode() in (path / "environ").read_bytes():
                    yield path
            except OSError:
                pass

    def memory(self, key="Pss:"):
        """In MiB, and how much of it each process has."""
        found = []
        for path in self.processes():
            try:
                lines = (path / "smaps_rollup").read_text().splitlines()
                name = " ".join((path / "cmdline").read_text().split("\0")[:3]).replace(str(self.root), "")
            except OSError:
                continue
            found.append((name, sum(int(line.split()[1]) for line in lines if line.startswith(key)) / 1024))
        return sum(size for _, size in found), found

    def processor(self):
        """Seconds of processor time of everything that still runs."""
        fields = [(path / "stat").read_text().rsplit(")", 1)[1].split() for path in self.processes()]
        return sum(int(field[11]) + int(field[12]) for field in fields) / os.sysconf("SC_CLK_TCK")

    def close(self):
        for path in list(self.processes()):
            try:
                os.kill(int(path.name), signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.child.wait()
        shutil.rmtree(self.root, ignore_errors=True)


class Opencode(Server):
    """opencode and thinkite, which have the same interface."""

    prefix, command = "OPENCODE", ["serve"]

    def launch(self):
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        self.base, password = f"http://127.0.0.1:{port}", "check"
        self.auth = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
        config = self.root / "config"
        config.mkdir()
        fake = {"name": "Fake", "capabilities": {"tools": True}, "limit": {"context": 200000, "output": 8000}}
        settings = json.dumps({
            "model": "fake/fake", "small_model": "fake/fake",
            "providers": {"fake": {"name": "Fake", "package": "aisdk:@ai-sdk/openai-compatible",
                                   "settings": {"baseURL": self.model + "/v1", "apiKey": "x"}, "models": {"fake": fake}}},
            "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
        })
        for name in ("opencode", "thinkite"):
            (config / f"{name}.json").write_text(settings)
        for kind in ("CONFIG", "DATA", "STATE", "CACHE"):
            self.env[f"XDG_{kind}_HOME"] = str(self.root / "home" / kind.lower())
        self.env |= {f"{self.prefix}_CONFIG_DIR": str(config), f"{self.prefix}_DB": str(self.root / "server.db"),
                     f"{self.prefix}_SERVER_PASSWORD": password, f"{self.prefix}_DISABLE_MODELS_FETCH": "1"}
        self.start([self.binary, *self.command, "--port", str(port)], lambda: self.ask("GET", "/api/info"))

    def ask(self, method, path, body=None):
        headers = {"Authorization": self.auth, "Content-Type": "application/json"}
        request = urllib.request.Request(self.base + path, None if body is None else json.dumps(body).encode(), headers,
                                         method=method)
        with urllib.request.urlopen(request, timeout=30) as answer:
            data = answer.read()
        return json.loads(data) if data else True

    def session(self):
        return self.ask("POST", "/api/session", {"title": "t"})["data"]["id"]

    def answers(self, session):
        messages = self.ask("GET", f"/api/session/{session}/message?limit=200")["data"]
        parts = [p for m in messages if m["type"] == "assistant" for p in m["content"]]
        return [p["text"] for p in parts if p["type"] == "text" and p["text"]]

    def turn(self, session, prompt):
        self.ask("POST", f"/api/session/{session}/prompt", {"text": prompt})
        # Whoever is asked for the whole conversation again and again needs memory for that, so this asks for little.
        eventually(lambda: session not in self.ask("GET", "/api/session/active")["data"], "an answer", pause=0.2)


class Thinkite(Opencode):
    prefix, command = "THINKITE", ["serve"]


class Jcode(Server):
    """Driven the way its own measurements do it. What it remembers across sessions is off, as there."""

    def launch(self):
        run = self.root / "run"
        home = self.root / "home" / ".jcode"
        home.mkdir()
        (home / "config.toml").write_text("")
        self.door = str(run / "bench-debug.sock")
        self.env |= {"TERM": "xterm-256color", "JCODE_HOME": str(home), "JCODE_RUNTIME_DIR": str(run),
                     "JCODE_API_BASE": self.model + "/v1", "ANTHROPIC_BASE_URL": self.model + "/v1",
                     "ANTHROPIC_API_KEY": "fake", "JCODE_DEBUG_CONTROL": "1", "JCODE_TEST_SESSION": "1",
                     "JCODE_NO_TELEMETRY": "1", "JCODE_MEMORY_ENABLED": "0", "JCODE_TEMP_SERVER": "1",
                     "JCODE_SERVER_OWNER_PID": str(os.getpid())}
        self.start([self.binary, "--no-update", "--no-selfdev", "serve", "--socket", str(run / "bench.sock")],
                   lambda: self.ask("sessions"))

    def ask(self, command, session=None):
        request = {"type": "debug_command", "id": 1, "command": command} | ({"session_id": session} if session else {})
        with socket.socket(socket.AF_UNIX) as door:
            door.settimeout(30)
            door.connect(self.door)
            door.sendall((json.dumps(request) + "\n").encode())
            for line in door.makefile():
                answer = json.loads(line)
                if answer.get("type") in (None, "debug_response") or "ok" in answer:
                    if not answer.get("ok"):
                        raise RuntimeError(f"{command[:40]}: {answer}")
                    return answer.get("output") or "-"
        raise RuntimeError("no answer")

    def session(self):
        session = json.loads(self.ask(f"create_session:{self.work}"))["session_id"]
        self.ask("set_model:claude-sonnet-4-6", session)
        return session

    def answers(self, session):
        return [m["content"] for m in json.loads(self.ask("history", session)) if m["role"] == "assistant" and m["content"]]

    def turn(self, session, prompt):
        expected = next(answer for asked, _, _, answer in TURNS if asked == prompt)
        self.ask("message:" + prompt, session)
        eventually(lambda: self.ask("last_response", session).strip() == expected, "an answer", pause=0.2)


class Crush(Server):
    """Its server with one workspace, in which all sessions are."""

    def launch(self):
        config = {"providers": {"fake": {"type": "completions", "base_url": self.model + "/v1", "api_key": "x", "models": [
            {"id": "fake", "name": "Fake", "context_window": 200000, "default_max_tokens": 8000}]}},
            "models": {size: {"provider": "fake", "model": "fake"} for size in ("large", "small")}}
        # Not in the project, so that the tools find the same files everywhere.
        settings = self.root / "home" / "config"
        settings.mkdir()
        (settings / "crush.json").write_text(json.dumps(config))
        for kind in ("CONFIG", "DATA", "STATE", "CACHE"):
            self.env[f"XDG_{kind}_HOME"] = str(self.root / "home" / kind.lower())
        self.env |= {"CRUSH_DISABLE_METRICS": "1", "CRUSH_DISABLE_PROVIDER_AUTO_UPDATE": "1",
                     "CRUSH_GLOBAL_CONFIG": str(settings), "CRUSH_DATA_DIR": str(self.root / "home" / "project")}
        self.door = str(self.root / "run" / "crush.sock")
        self.start([self.binary, "server", "--host", "unix://" + self.door], lambda: self.ask("GET", "/v1/health"))
        self.place = "/v1/workspaces/" + self.ask("POST", "/v1/workspaces", {
            "path": str(self.work), "client_id": str(uuid.uuid4()), "permission_mode": "yolo"})["id"]
        self.ask("POST", self.place + "/agent/init", {})

    def ask(self, method, path, body=None):
        line = http.client.HTTPConnection("crush", timeout=30)
        line.sock = socket.socket(socket.AF_UNIX)
        line.sock.settimeout(30)
        try:
            line.sock.connect(self.door)
            line.request(method, path, None if body is None else json.dumps(body), {"Content-Type": "application/json"})
            answer = line.getresponse()
            data = answer.read()
        finally:
            line.close()
        if answer.status >= 300:
            raise RuntimeError(f"{method} {path}: {answer.status} {data[:300]}")
        return json.loads(data) if data.strip() else True

    def session(self):
        return self.ask("POST", self.place + "/sessions", {"title": "t"})["id"]

    def answers(self, session):
        messages = self.ask("GET", f"{self.place}/sessions/{session}/messages")
        parts = [part for m in messages if m["role"] == "assistant" for part in m["parts"]]
        return [part["data"]["text"] for part in parts if part["type"] == "text" and part["data"]["text"]]

    def turn(self, session, prompt):
        before = Model.asked
        self.ask("POST", self.place + "/agent", {"session_id": session, "run_id": str(uuid.uuid4()), "prompt": prompt})
        eventually(lambda: Model.asked > before, "a request", pause=0.02)
        eventually(lambda: not self.ask("GET", f"{self.place}/agent/sessions/{session}")["is_busy"], "an answer", pause=0.2)


class Pi(Server):
    """One process for each session, the way it is used."""

    def copy(self, binary):
        shutil.copytree(binary.parent, self.root / "program")
        return str(self.root / "program" / binary.name)

    def launch(self):
        home = self.root / "home" / "pi"
        home.mkdir()
        (home / "models.json").write_text(json.dumps({"providers": {"fake": {
            "baseUrl": self.model + "/v1", "api": "openai-completions", "apiKey": "x",
            "models": [{"id": "fake", "contextWindow": 200000, "maxTokens": 8000}]}}}))
        self.env |= {"PI_CODING_AGENT_DIR": str(home), "PI_OFFLINE": "1"}
        self.lines, self.spare = {}, None
        self.spare = self.open()

    def open(self):
        argv = [self.binary, "--mode", "rpc", "--provider", "fake", "--model", "fake"]
        errors = open(self.root / "log", "ab")
        begun = time.time()
        child = subprocess.Popen(BEFORE + argv, cwd=self.work, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=errors, start_new_session=True)
        name = str(child.pid)
        self.lines[name] = child
        self.ask(name, "get_state")
        if self.spare is None:
            self.child, self.took = child, time.time() - begun
        return name

    def until(self, session, wanted):
        for line in self.lines[session].stdout:
            record = json.loads(line)
            if wanted(record):
                return record
        raise RuntimeError("pi has ended")

    def ask(self, session, command, **more):
        child, number = self.lines[session], uuid.uuid4().hex
        child.stdin.write(json.dumps({"id": number, "type": command, **more}).encode() + b"\n")
        child.stdin.flush()
        answer = self.until(session, lambda record: record.get("id") == number and record["type"] == "response")
        assert answer["success"], answer
        return answer.get("data")

    def session(self):
        ready, self.spare = self.spare, ""
        return ready or self.open()

    def answers(self, session):
        messages = self.ask(session, "get_messages")["messages"]
        parts = [part for m in messages if m["role"] == "assistant" for part in m["content"]]
        return [part["text"] for part in parts if part["type"] == "text" and part["text"]]

    def turn(self, session, prompt):
        self.ask(session, "prompt", message=prompt)
        self.until(session, lambda record: record["type"] == "agent_settled")


KINDS = {"thinkite": Thinkite, "opencode": Opencode, "jcode": Jcode, "crush": Crush, "pi": Pi}


def sample(kind, binary, count, model):
    Model.steps.clear()
    server = KINDS[kind](binary, model)
    try:
        server.launch()
        time.sleep(2)
        idle, _ = server.memory()
        launched = server.processor()
        sessions = [server.session() for _ in range(count)]
        with ThreadPoolExecutor(count) as workers:
            for prompt, *_ in TURNS:
                list(workers.map(lambda session: server.turn(session, prompt), sessions))
                time.sleep(1 if TURNS is SHORT else 0.2)
        time.sleep(1)
        worked, processes = server.memory()
        spent = server.processor()
        steps = statistics.median(Model.steps)
        # Some give memory back only after a while (jcode after about 15 s).
        time.sleep(9)
        before = server.processor()
        time.sleep(20)
        idling = (server.processor() - before) / 20
        rested, _ = server.memory()
        anon, _ = server.memory("Pss_Anon:")
        for session in sessions:
            found = [answer.strip() for answer in server.answers(session)]
            assert found == [turn[3] for turn in TURNS] or sorted(found) == sorted(turn[3] for turn in TURNS), (session, found)
        assert not Model.wrong, Model.wrong[:3]
        return {"start_ms": server.took * 1000, "idle": idle, "worked": worked, "rested": rested, "anon": anon,
                "processor_s": spent - launched, "idle_ms": idling * 1000, "step_ms": steps * 1000, "processes": [f"{name.strip()}: {size:.1f}" for name, size in processes]}
    except BaseException:
        print((server.root / "log").read_text()[-3000:], file=sys.stderr)
        raise
    finally:
        server.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repeats", type=int, default=5)
    parser.add_argument("--sessions", default="1,5,10")
    parser.add_argument("--long", action="store_true", help="thirty turns with more to read")
    parser.add_argument("--cores", help="such as 0,2: the servers run on these only")
    parser.add_argument("--json", type=Path)
    parser.add_argument("servers", nargs="+", metavar="NAME=PATH")
    args = parser.parse_args()
    if args.long:
        global TURNS, PACE, PIECE
        TURNS, PACE, PIECE = list(long_turns()), 0.02, 60
    if args.cores:
        BEFORE.extend(["taskset", "-c", args.cores])
    counts = [int(count) for count in args.sessions.split(",")]
    api = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    api.daemon_threads = True
    threading.Thread(target=api.serve_forever, daemon=True).start()
    model = f"http://127.0.0.1:{api.server_port}"
    runs = []
    for repeat in range(args.repeats):
        for server in args.servers:
            kind, binary = server.split("=", 1)
            # Turned around every other time, so that neither always comes first.
            for count in counts if repeat % 2 == 0 else reversed(counts):
                run = {"server": kind, "sessions": count, "repeat": repeat, **sample(kind, binary, count, model)}
                runs.append(run)
                print(json.dumps({key: round(value, 1) if isinstance(value, float) else value for key, value in run.items()}),
                      file=sys.stderr, flush=True)
    if args.json:
        args.json.write_text(json.dumps(runs, indent=1))
    keys = ["start_ms", "idle", "worked", "rested", "anon", "processor_s", "idle_ms", "step_ms"]
    print(f"{'median':10} sessions " + " ".join(f"{key:>11}" for key in keys))
    for server in dict.fromkeys(run["server"] for run in runs):
        for count in counts:
            of = [run for run in runs if run["server"] == server and run["sessions"] == count]
            print(f"{server:10} {count:8} " + " ".join(f"{statistics.median(run[key] for run in of):11.1f}" for key in keys))
        if len(counts) > 1:
            of = {(run["repeat"], run["sessions"]): run["worked"] for run in runs if run["server"] == server}
            low, high = min(counts), max(counts)
            each = [(of[n, high] - of[n, low]) / (high - low) for n in range(args.repeats)]
            print(f"{server:10} each more session: {statistics.median(each):.2f} MiB ({min(each):.2f} to {max(each):.2f})")


if __name__ == "__main__":
    main()
