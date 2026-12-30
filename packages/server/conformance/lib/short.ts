// What is compared of a run: what the user gets to see and what the model gets to hear, as text that one can read.
import type { Names } from "./normalize"

/** Bookkeeping. What it is good for shows elsewhere. */
const UNSEEN = new Set(["time", "tokens", "snapshot", "cursor", "location", "projectID", "rawFinish", "executed", "keepID"])
const seen = (value: any): any => {
  if (Array.isArray(value)) return value.map(seen)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).filter(([key, v]) => !UNSEEN.has(key) && !(key === "cost" && typeof v === "number") && !/^msg_/.test(String(v))).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, v]) => [key, seen(v)]))
}
/** Of a very long text the two ends, and a number that changes with what is between them. */
function cut(value: any): any {
  if (Array.isArray(value)) return value.map(cut)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, cut(v)]))
  if (typeof value !== "string" || (value.length < 1500 && value.split("\n").length < 60)) return value
  return `${value.slice(0, 200)}\n… ${value.length} characters, ${Bun.hash.crc32(value).toString(16)} …\n${value.slice(-200)}`
}
const inset = (text: string, by = "  ") => text.replace(/\n(?=.)/g, "\n" + by)

/** JSON on one line if it is short, otherwise with a line for each member. */
function json(value: any): string {
  const line = JSON.stringify(value) ?? "null"
  if (line.length < 160 || !value || typeof value !== "object") return line
  const list = Array.isArray(value), members = list ? value.map(json) : Object.entries(value).map(([key, v]) => `${key}: ${json(v)}`)
  return `${list ? "[" : "{"}\n  ${inset(members.join("\n"))}\n${list ? "]" : "}"}`
}
const words = (value: any): string => (typeof value === "string" ? value : Array.isArray(value) && value.length && value.every((v) => v?.type === "text") ? value.map((v) => v.text).join("\n") : json(value))
/** The rest of an object, if there is any. */
const more = (value: object) => (Object.values(value).some((v) => v !== undefined) ? ` ${json(value)}` : "")

export class Short {
  readonly lines: string[] = []
  constructor(private readonly names: Names) {}
  add = (text: string) => void this.lines.push(inset(text, "    "))
  step = (name: string) => void this.lines.push("", `# ${name}`)
  /** Leaves out what is not compared first, so that it does not count when the rest is numbered. */
  private named = (value: unknown) => cut(this.names.value(seen(value))) as any

  reply(what: string, sent: unknown, status: number, got: any) {
    const messages = /\/message(\?|$)/.test(what) && Array.isArray(got?.data) ? (got.data as any[]) : undefined
    const body = messages || got === undefined || got === "" ? "" : ` ${words(this.named(got?.data ?? got))}`
    this.add(`${this.names.text(what)}${sent === undefined ? "" : ` ${json(this.named(sent))}`}${status ? ` ${status}` : ""}${body}`)
    messages?.forEach((message) => this.message(this.named(message)))
  }
  private message({ type, id: _, ...message }: any) {
    if (type !== "assistant") {
      const { text, ...rest } = message
      return this.add(`  ${type}:${text === undefined ? "" : ` ${text}`}${more(rest)}`)
    }
    const { content, finish, error, agent, model } = message
    for (const part of content)
      if (part.type === "tool") {
        const { status, input, content, error, ...rest } = part.state
        this.add(`  ${part.name} ${json(input)}\n${status}: ${words(error ?? content ?? "")}${more(rest)}`)
      } else this.add(`  ${part.type}: ${part.text}`)
    this.add(`  (${finish}, ${agent}, ${model.id})${error ? ` ${json(error)}` : ""}`)
  }

  /** What the model was asked, without what it had heard before. */
  asked(from: string, { settings, tools, messages, ...rest }: any) {
    this.add(`model for ${this.names.text(from)}${more(rest)}${settings ? `\nsettings ${json(this.named(settings))}` : ""}${tools ? `\ntools ${tools.join(" ")}` : ""}`)
    for (const { role, content, tool_calls, tool_call_id: _, ...rest } of this.named(messages)) {
      if (content !== null && content !== undefined) this.add(`  ${role}: ${words(content)}${more(rest)}`)
      for (const call of tool_calls ?? []) this.add(`  ${role} calls ${call.function.name} ${call.function.arguments}`)
    }
  }
  event = ({ type, data }: any) => this.add(`  ${type}${more(this.named(data ?? {}))}`)
}
