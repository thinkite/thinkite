// Replaces what may differ between two correct runs: IDs, times, paths, ports. IDs become <kind>#<n> in order of first
// appearance, so two places that name the same thing still have to name the same thing.

export class Names {
  private readonly known = new Map<string, string>()
  private readonly count = new Map<string, number>()
  private readonly ports = new Map<number, string>()
  constructor(private readonly swaps: [string | RegExp, string][]) {}
  port = (port: number) => void this.ports.set(port, `<port ${this.ports.size + 1}>`)
  name(kind: string, value: string) {
    const key = `${kind}:${value}`
    if (!this.known.has(key)) {
      const n = (this.count.get(kind) ?? 0) + 1
      this.count.set(kind, n)
      this.known.set(key, `${kind}#${n}`)
    }
    return this.known.get(key)!
  }
  text(value: string): string {
    for (const [from, to] of this.swaps) value = value.replaceAll(from as string, to)
    for (const [port, name] of this.ports) value = value.replace(new RegExp(`\\b${port}\\b`, "g"), name)
    return value
      // The order of what stands in a login address does not matter.
      .replace(/(\/authorize\?)(\S+)/g, (_, start, query) => start + query.split("&").sort().join("&"))
      .replace(/(?<![0-9A-Za-z])([a-z]+)_[0-9a-f]{12}[0-9A-Za-z]{14}(?![0-9A-Za-z])/g, (id, kind) => this.name(kind, id))
      .replace(/\bmcp_[0-9a-f]{16}\b/g, (id) => this.name("mcp", id))
      .replace(/\b(code_challenge|state)=[\w-]+/g, "$1=<random>")
      .replace(/(wallTimeSeconds\\*"?: ?)[\d.]+/g, "$1<seconds>")
      .replace(/(word\d+ )+/g, "<words>")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, (id) => this.name("uuid", id))
      .replace(/\b[0-9a-f]{40}\b/g, (id) => this.name("sha", id))
      .replace(/\b[0-9a-f]{64}\b/g, (id) => this.name("sha256", id))
      .replace(/\b20\d\d-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?/g, "<time>")
      .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]* [A-Z][a-z]{2} \d\d 20\d\d\b/g, "<time>")
      .replace(/\b(1[789]|2\d)\d{11}\b/g, "<time>")
      // Another year than the present one would be a mistake, so that stays.
      .replace(`The current year is ${new Date().getFullYear()}.`, "The current year is <year>.")
      .replace(/\b\d+(\.\d+)?( ?ms| ?s| seconds?| milliseconds?)\b/g, "<duration>")
      .replace(/(127\.0\.0\.1|localhost)(:|%3A)\d{4,5}/g, "<host>")
      .replace(/\berr_[0-9a-f]{8}\b/g, "err_<random>")
      .replace(/\bPID:? \d+/gi, "PID <pid>")
  }
  // `transport: "websocket"` only makes answers of OpenAI faster. Servers may do without.
  value(value: unknown, key = ""): unknown {
    if (typeof value === "string") return /^(previous|next)$/.test(key) && value.length > 20 && !value.includes(" ") ? "<cursor>" : key === "slug" ? "<slug>" : key === "version" ? "<version>" : this.text(value)
    if (typeof value === "number") {
      if (value > 1.6e12 && value < 3e12) return "<time>"
      if (key === "port") return this.ports.get(value) ?? value
      if (key === "progressToken") return "<token>"
      return /^(pid|duration|elapsed|latency|wallTimeSeconds|completed|ran|started|ended|firstToken)$/i.test(key) ? `<${key}>` : value
    }
    // The Rust SDK (0.1.1) sends a picture that a tool returned without its name, which opencode puts in front of it.
    if (Array.isArray(value)) return value.filter((v, i) => !(v?.type === "text" && /^[^\s]+\.(png|jpe?g|gif|webp)$/.test(v.text) && value[i + 1]?.type === "image_url")).map((v) => this.value(v))
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).filter(([k, v]) => !(k === "transport" && v === "websocket")).map(([k, v]) => [this.text(k), this.value(v, k)]))
    return value
  }
}
