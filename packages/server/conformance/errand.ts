// Checks `thinkite run`, which has no server and so no place in the other tests.
//   bun conformance/errand.ts target/debug/thinkite [part of a name]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Model } from "./lib/model"

const [program, only = ""] = process.argv.slice(2)
if (!program) throw new Error("which program?")
const PATH = (() => {
  const git = process.platform === "darwin" ? Bun.spawnSync(["xcrun", "-f", "git"]).stdout.toString().trim() : ""
  return git ? `${path.dirname(git)}:${process.env.PATH}` : process.env.PATH!
})()

/** A folder with settings of its own, and a model that does what it is told. */
class Place {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "errand-")))
  readonly project = path.join(this.root, "project")
  readonly model = new Model()
  constructor() {
    fs.mkdirSync(this.project)
    fs.writeFileSync(path.join(this.project, "a.txt"), "one\ntwo\n")
    const fake = { name: "Fake", capabilities: { tools: true }, limit: { context: 100000, output: 8000 } }
    fs.mkdirSync(path.join(this.root, "config"))
    fs.writeFileSync(path.join(this.root, "config/thinkite.json"), JSON.stringify({
      model: "fake/fake",
      providers: { fake: { name: "Fake", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: this.model.url, apiKey: "x" }, models: { fake, other: fake } } },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    }))
  }
  start(args: string[], input = "") {
    const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, path.join(this.root, `xdg-${name}`)]))
    return Bun.spawn([path.resolve(program!), "run", ...args], {
      cwd: this.project,
      env: { PATH, HOME: this.root, TMPDIR: os.tmpdir(), ...dirs, THINKITE_CONFIG_DIR: path.join(this.root, "config"), THINKITE_DISABLE_MODELS_FETCH: "1" },
      stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
    })
  }
  async run(args: string[], input?: string) {
    const child = this.start(args, input)
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { out, err, code }
  }
  async lines(args: string[], input?: string) {
    const done = await this.run(["--format", "json", ...args], input)
    return { ...done, lines: done.out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) }
  }
  async close() {
    this.model.stop()
    fs.rmSync(this.root, { recursive: true, force: true })
  }
}

function same(got: unknown, wanted: unknown, what: string) {
  if (!Bun.deepEquals(got, wanted)) throw new Error(`${what}: ${JSON.stringify(got)?.slice(0, 600)} and not ${JSON.stringify(wanted)}`)
}
const kinds = (lines: any[]) => lines.map((line) => line.type)
const tool = (lines: any[]) => lines.find((line) => line.type === "tool_use").part

const checks: Record<string, (place: Place) => Promise<void>> = {
  async "a reply"(place) {
    const { out, err, code } = await place.run(["hello", "there"])
    same([out, err, code], ["You said: hello there\n", "", 0], "printed")
  },
  async "a task from the standard input"(place) {
    same((await place.run([], "from a pipe")).out, "You said: from a pipe\n", "printed")
  },
  async "no task"(place) {
    const { out, err, code } = await place.run([])
    same([out, code, /no task/.test(err)], ["", 1, true], "printed")
    same(place.model.asked.length, 0, "requests")
  },
  async "lines of json"(place) {
    const { lines, code, err } = await place.lines(["--auto", 'DO shell {"command":"echo hi"}'])
    same([code, err], [0, ""], "end")
    same(kinds(lines), ["step_start", "tool_use", "step_finish", "step_start", "text", "step_finish"], "lines")
    const { state, tool: name, type } = tool(lines)
    same([type, name, state.status, state.input, state.output.trim(), state.time.end >= state.time.start], ["tool", "shell", "completed", { command: "echo hi" }, "hi", true], "the call")
    same(new Set(lines.map((line) => line.sessionID)).size, 1, "sessions")
    const { tokens, reason, cost } = lines.at(-1).part
    same([tokens.input, tokens.output, tokens.cache.read, reason, cost], [10, 5, 0, "stop", 0], "what it cost")
  },
  async "nothing is allowed without --auto"(place) {
    const { lines, code, err } = await place.lines(['DO shell {"command":"touch made"}'])
    same([code, tool(lines).state.status, /not allowed without --auto/.test(err)], [0, "error", true], "end")
    same(fs.existsSync(path.join(place.project, "made")), false, "the command ran")
  },
  async "nobody answers a question"(place) {
    const question = { questions: [{ question: "Which one?", header: "Choice", options: [{ label: "A", description: "a" }] }] }
    const { lines, code } = await place.lines(["--auto", `DO question ${JSON.stringify(question)}`])
    same([code, /cannot ask the user/.test(tool(lines).state.error), lines.at(-1).type], [0, true, "step_finish"], "end")
  },
  async "it waits for what runs in the background"(place) {
    const { lines, code } = await place.lines(["--auto", 'DO shell {"command":"sleep 1; echo late > late.txt","background":true}'])
    same([code, kinds(lines).includes("background_wait")], [0, true], "end")
    same(fs.readFileSync(path.join(place.project, "late.txt"), "utf8"), "late\n", "the file")
    same(kinds(lines).filter((kind) => kind === "step_start").length, 3, "steps")
  },
  async "and for a subagent, whose steps are not printed"(place) {
    const { lines, code } = await place.lines(["--auto", 'DO subagent {"agent":"general","description":"Help","prompt":"DO later done"}'])
    same([code, tool(lines).tool, new Set(lines.map((line) => line.sessionID)).size], [0, "subagent", 1], "end")
  },
  async "going on"(place) {
    const first = await place.lines(["--title", "Mine", "one"])
    await place.lines(["two"])
    const third = await place.lines(["--session", first.lines[0].sessionID, "three"])
    same(third.lines[0].sessionID, first.lines[0].sessionID, "the session")
    const said = JSON.stringify(place.model.asked.filter((asked) => asked.last.includes("three")).at(-1)!.body.messages)
    same([said.includes("one"), said.includes("two")], [true, false], "what the model sees")
    const last = await place.lines(["-c", "four"])
    same([last.code, last.err], [0, ""], "going on with the latest")
    same(last.lines[0].sessionID, first.lines[0].sessionID, "the latest session")
  },
  async "another model"(place) {
    await place.run(["-m", "fake/other", "hello"])
    same(place.model.asked.find((asked) => asked.last.includes("hello"))?.body.model, "other", "model")
    const wrong = await place.lines(["-m", "fake/none", "hello"])
    same([wrong.code, wrong.lines.at(-1).type], [1, "error"], "an unknown one")
    same((await place.run(["-m", "none", "hello"])).code, 1, "no model at all")
  },
  async "a file"(place) {
    await place.run(["-f", "a.txt", "--", "look"])
    same(JSON.stringify(place.model.asked[0]!.body.messages).includes("one\\\\ntwo") || JSON.stringify(place.model.asked[0]!.body.messages).includes("one\\ntwo"), true, "the model has it")
  },
  async "the model fails"(place) {
    const { lines, code } = await place.lines(["DO fail 401"])
    same([code, lines.at(-1).type, /failed on purpose/.test(JSON.stringify(lines.at(-1).error))], [1, "error", true], "end")
  },
  async "stopped from outside"(place) {
    const child = place.start(["--auto", 'DO shell {"command":"echo $$ > pid; sleep 60"}'])
    const file = path.join(place.project, "pid")
    while (!fs.existsSync(file) || !fs.readFileSync(file, "utf8").trim()) await Bun.sleep(20)
    const pid = Number(fs.readFileSync(file, "utf8"))
    child.kill("SIGTERM")
    same(await child.exited, 143, "exit code")
    let runs = true
    try { process.kill(pid, 0) } catch { runs = false }
    same(runs, false, "the command still runs")
  },
}

const wanted = Object.entries(checks).filter(([name]) => name.includes(only))
let wrong = 0
await Promise.all(wanted.map(async ([name, check]) => {
  const place = new Place()
  try {
    const late = Bun.sleep(30_000).then(() => { throw new Error("takes too long") })
    await Promise.race([check(place), late])
  } catch (error) {
    wrong++
    console.log(`WRONG ${name}\n  ${String(error).slice(0, 1500)}`)
  } finally {
    await place.close()
  }
}))
console.log(`${wanted.length - wrong} of ${wanted.length} fine`)
process.exit(wrong ? 1 : 0)
