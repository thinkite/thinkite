import { scenario } from "../lib/scenario"

const page = (port: number) => `exec python3 -m http.server ${port} --bind 127.0.0.1`
const server = (input: object) => `DO server ${JSON.stringify(input)}`

export default [
  scenario("servers for the user", async (t) => {
    const id = await t.session("servers"), list = () => t.call("GET", "/api/experimental/server")
    const say = async (input: object) => { await t.say(id, server(input)); await t.idle(id) }
    await t.step("nothing yet", list)
    await t.step("started", async () => { await t.run(id, server({ name: "web", port: 47811, command: page(47811) })); await list() })
    await t.step("the same again", () => t.run(id, server({ name: "web", port: 47811, command: page(47811) })))
    await t.step("a port that is taken", () => t.run(id, server({ name: "api", port: 47811, command: page(47811) })))
    await t.step("one that runs already, under its own name", async () => { await say({ name: "docs", port: 47811 }); await list() })
    await t.step("nobody there", () => say({ name: "docs", port: 47819 }))
    await t.step("ends right away", async () => { await t.run(id, server({ name: "broken", port: 47812, command: "echo no such module; exit 3" })); await list() })
    await t.step("a folder that is not there", () => t.run(id, server({ name: "lost", port: 47812, command: page(47812), workdir: "nowhere" })))
    await t.step("another command takes its place", async () => { await t.run(id, server({ name: "web", port: 47813, command: page(47813) })); await list() })
    await t.step("what the user does not want", async () => {
      const all = async () => (await t.quiet("GET", "/api/experimental/server")) as { id: string; name: string; status: string }[]
      for (const one of await all()) await t.call("DELETE", `/api/experimental/server/${one.id}`)
      await t.server.until("the end", async () => (await all()).every((one) => one.status !== "running")); await list()
      for (const one of await all()) await t.call("DELETE", `/api/experimental/server/${one.id}`)
      await list()
    })
    await t.step("no arguments", () => say({ name: "web" }))
    await t.step("a port that does not exist", () => say({ name: "web", port: 99999 }))
  }),

  scenario("a server on another port", async (t) => {
    const id = await t.session("moved")
    await t.step("started", () => t.run(id, server({ name: "web", port: 47821, command: `echo Port 47821 is in use, trying another one...; ${page(47822)}` })))
    await t.step("told the right one", async () => { await t.say(id, server({ name: "web", port: 47822 })); await t.idle(id); await t.call("GET", "/api/experimental/server") })
  }),
]
