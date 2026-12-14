// Turns Playwright's AI snapshot (the whole page, one line per node) into
// something an agent can afford to read: wrappers without a name are folded
// away, short groups go on one line, and the result is cut to a line budget
// with the controls and headings kept first. Pure text work, no browser.

const CONTROLS = new Set([
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "listbox",
]);
const CHOICES = new Set([
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
]);
const LANDMARKS = new Set([
  "heading",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "banner",
  "navigation",
  "main",
  "contentinfo",
  "complementary",
  "form",
  "search",
  "region",
]);
// Roles that only hold other things. Without a name of their own they say
// nothing, so their children move up.
const WRAPPERS = new Set([
  "generic",
  "group",
  "rowgroup",
  "table",
  "row",
  "cell",
  "list",
  "listitem",
  "none",
  "presentation",
]);
// Wrappers that are worth one line when they hold several things: they say
// which things belong together.
const GROUPING = new Set(["row", "listitem"]);
// Roles whose ref nobody needs for acting on the page.
const NO_REF = new Set([
  "generic",
  "group",
  "rowgroup",
  "table",
  "row",
  "cell",
  "list",
  "listitem",
  "paragraph",
  "text",
  "strong",
  "emphasis",
  "time",
  "columnheader",
  "rowheader",
]);

export const DEFAULT_MAX_LINES = 80;
export const MAX_MAX_LINES = 400;
const MAX_LINE_CHARS = 220;

export interface SnapshotOptions {
  /** Default 80, at most 400. */
  maxLines?: number;
  /** Only lines containing this text, or matching /regex/flags. */
  find?: string;
  /** With find: lines to show around each match. */
  context?: number;
  /** Controls only, as a flat list. */
  interactive?: boolean;
  /** When lines are cut, keep plain text before links. */
  text?: boolean;
  /** Show where links point. */
  urls?: boolean;
  /** Only what changed since `previous`. */
  diff?: boolean;
}

interface Node {
  role: string;
  name: string;
  attrs: string[];
  ref: string;
  clickable: boolean;
  value: string;
  url?: string;
  children: Node[];
}

interface Line {
  text: string;
  rank: number;
}

function splitKey(body: string): { key: string; value: string } {
  // "key: value" where the key may be a YAML single-quoted string and may
  // contain a double-quoted name.
  if (body.startsWith("'")) {
    let key = "";
    let i = 1;
    for (; i < body.length; i++) {
      if (body[i] === "'") {
        if (body[i + 1] === "'") {
          key += "'";
          i++;
          continue;
        }
        break;
      }
      key += body[i];
    }
    const rest = body.slice(i + 1);
    return { key, value: rest.startsWith(":") ? rest.slice(1).trim() : "" };
  }
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && quoted) i++;
    else if (ch === '"') quoted = !quoted;
    else if (
      ch === ":" &&
      !quoted &&
      (i === body.length - 1 || body[i + 1] === " ")
    ) {
      return { key: body.slice(0, i), value: body.slice(i + 1).trim() };
    }
  }
  return { key: body, value: "" };
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return String(JSON.parse(value));
    } catch {}
  }
  return value;
}

/** Playwright's snapshot text as a tree. */
export function parse(text: string): Node[] {
  const root: Node = {
    role: "root",
    name: "",
    attrs: [],
    ref: "",
    clickable: false,
    value: "",
    children: [],
  };
  const stack: { depth: number; node: Node }[] = [{ depth: -1, node: root }];
  for (const line of text.split("\n")) {
    const match = /^(\s*)- (.*)$/.exec(line);
    if (!match) continue;
    const depth = (match[1] ?? "").length / 2;
    const { key, value } = splitKey(match[2] ?? "");
    while ((stack.at(-1)?.depth ?? -1) >= depth) stack.pop();
    const parent = stack.at(-1)?.node ?? root;
    const role = /^\S+/.exec(key)?.[0] ?? "";
    if (role === "/url") {
      parent.url = unquote(value);
      continue;
    }
    const name = /^\S+ "((?:[^"\\]|\\.)*)"/.exec(key);
    // The [attributes], after the name.
    const tail = key.slice(name ? name[0].length : role.length);
    const node: Node = {
      role,
      name: name ? unquote(`"${name[1]}"`) : "",
      attrs: [...tail.matchAll(/\[([^\]]+)\]/g)]
        .map((m) => m[1] ?? "")
        .filter((a) => !a.startsWith("ref=") && a !== "cursor=pointer"),
      ref: /\[ref=([^\]]+)\]/.exec(tail)?.[1] ?? "",
      clickable: tail.includes("[cursor=pointer]"),
      value: unquote(value),
      children: [],
    };
    parent.children.push(node);
    stack.push({ depth, node });
  }
  return root.children;
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text || "");
const acts = (node: Node) => CONTROLS.has(node.role) || CHOICES.has(node.role);

function tidy(nodes: Node[]): Node[] {
  const out: Node[] = [];
  for (const node of nodes) {
    // Separators like "|" and "(".
    if (node.role === "text" && !hasWords(node.value)) continue;
    node.children = tidy(node.children);
    // A named control already says what its plain-text children say.
    if (
      node.name &&
      acts(node) &&
      node.children.every(
        (child) =>
          child.children.length === 0 && !acts(child) && !child.clickable,
      )
    )
      node.children = [];
    const bare =
      !node.name &&
      !node.value &&
      !(node.clickable && !node.children.some(acts));
    if (WRAPPERS.has(node.role) && bare) {
      if (node.children.length === 0) continue;
      if (GROUPING.has(node.role) && node.children.length >= 2) {
        node.ref = "";
        out.push(node);
      } else {
        out.push(...node.children);
      }
      continue;
    }
    out.push(node);
  }
  return out;
}

function clip(text: string, max = MAX_LINE_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function label(node: Node, options: SnapshotOptions): string {
  let out = node.role;
  if (node.name) out += ` ${JSON.stringify(clip(node.name, 120))}`;
  for (const attr of node.attrs) out += ` [${attr}]`;
  if (node.ref && (acts(node) || node.clickable || !NO_REF.has(node.role)))
    out += ` [ref=${node.ref}]`;
  if (options.urls && node.url) out += ` -> ${node.url}`;
  if (node.value) out += `: ${clip(node.value, 160)}`;
  return out;
}

function inline(node: Node, options: SnapshotOptions): string {
  const plain =
    NO_REF.has(node.role) && !node.clickable && node.attrs.length === 0;
  if (plain) return clip(node.name || node.value, 160);
  return label(node, options);
}

function rank(roles: string[]): number {
  if (roles.some((role) => LANDMARKS.has(role) || CONTROLS.has(role))) return 0;
  if (roles.some((role) => CHOICES.has(role))) return 1;
  return 2;
}

function render(
  nodes: Node[],
  depth: number,
  options: SnapshotOptions,
  out: Line[],
): Line[] {
  const pad = "  ".repeat(depth);
  for (const node of nodes) {
    const head = label(node, options);
    const leaves =
      node.children.length > 0 &&
      node.children.every((child) => child.children.length === 0);
    if (leaves) {
      const joined = node.children
        .map((child) => inline(child, options))
        .join(" · ");
      if (head.length + joined.length <= MAX_LINE_CHARS) {
        out.push({
          text: `${pad}- ${head}: ${joined}`,
          rank: rank([node.role, ...node.children.map((c) => c.role)]),
        });
        continue;
      }
    }
    // A group marker says nothing without its children, so it is the last
    // thing to keep when lines are cut.
    const marker = GROUPING.has(node.role) && !node.name && !node.value;
    out.push({
      text: `${pad}- ${head}${node.children.length ? ":" : ""}`,
      rank: marker ? 3 : rank([node.role]),
    });
    render(node.children, depth + 1, options, out);
  }
  return out;
}

function flatControls(
  nodes: Node[],
  options: SnapshotOptions,
  out: Line[],
): Line[] {
  for (const node of nodes) {
    if (
      acts(node) ||
      node.clickable ||
      node.role === "alert" ||
      node.role === "dialog" ||
      node.role === "alertdialog"
    ) {
      out.push({
        text: `- ${label(node, options)}`,
        rank: CONTROLS.has(node.role) ? 0 : 1,
      });
    }
    flatControls(node.children, options, out);
  }
  return out;
}

/** One line per node, no nesting and no joining, so a diff shows the nodes
 *  that changed and nothing else. */
function flatLabels(nodes: Node[], out: string[]): string[] {
  for (const node of nodes) {
    const bare = WRAPPERS.has(node.role) && !node.name && !node.value;
    // Without [active]: where the focus sits changes with every click and
    // would show up as a change of its own.
    if (!bare) out.push(label(node, {}).replace(" [active]", ""));
    flatLabels(node.children, out);
  }
  return out;
}

function matcher(find: string): (text: string) => boolean {
  const regex = /^\/(.+)\/([a-z]*)$/.exec(find);
  if (regex) {
    const re = new RegExp(regex[1] ?? "", (regex[2] ?? "").replace("g", ""));
    return (text) => re.test(text);
  }
  const needle = find.toLowerCase();
  return (text) => text.toLowerCase().includes(needle);
}

const refOf = (line: string) => /\[ref=([^\]]+)\]/.exec(line)?.[1];

export interface Compacted {
  /** What the agent reads. */
  text: string;
  /** One line per node of this snapshot: what a later diff compares with. */
  labels: string[];
}

/** `previous`: the `labels` of an earlier call, for `diff`. */
export function compact(
  raw: string,
  options: SnapshotOptions = {},
  previous?: string[],
): Compacted {
  const maxLines = Math.max(
    1,
    Math.min(
      MAX_MAX_LINES,
      Math.round(Number(options.maxLines) || DEFAULT_MAX_LINES),
    ),
  );
  const tree = tidy(parse(raw));
  const all = options.interactive
    ? flatControls(tree, options, [])
    : render(tree, 0, options, []);
  const lines = all.map((line) => line.text);
  const labels = flatLabels(tree, []);
  let shown: string[];
  let note = "";

  if (options.diff && previous) {
    const left = new Map<string, number>();
    for (const line of previous) left.set(line, (left.get(line) ?? 0) + 1);
    const added: string[] = [];
    for (const line of labels) {
      const count = left.get(line) ?? 0;
      if (count > 0) left.set(line, count - 1);
      else added.push(`+ ${line}`);
    }
    let removed: string[] = [];
    for (const [line, count] of left)
      for (let i = 0; i < count; i++) removed.push(`- ${line}`);
    // The same element on both sides (same ref) changed state or content:
    // one line instead of an add and a remove.
    const gone = new Map<string, string>();
    for (const line of removed) {
      const ref = refOf(line);
      if (ref && !gone.has(ref)) gone.set(ref, line);
    }
    const changed: string[] = [];
    const fresh: string[] = [];
    for (const line of added) {
      const ref = refOf(line);
      const before = ref ? gone.get(ref) : undefined;
      if (!ref || !before) {
        fresh.push(line);
        continue;
      }
      gone.delete(ref);
      removed = removed.filter((other) => other !== before);
      changed.push(
        `~ ${line.slice(2)}   (was: ${before.slice(2).replace(/\s*\[ref=[^\]]+\]/, "")})`,
      );
    }
    const changes = [...changed, ...fresh, ...removed];
    shown = changes.slice(0, maxLines);
    const counts = [
      changed.length ? `${changed.length} changed` : "",
      fresh.length ? `${fresh.length} added` : "",
      removed.length ? `${removed.length} removed` : "",
    ]
      .filter(Boolean)
      .join(", ");
    note =
      changes.length === 0
        ? "[no changes since the last snapshot]"
        : `[${counts} since the last snapshot${changes.length > shown.length ? `; first ${shown.length} shown` : ""}]`;
  } else if (options.find) {
    const find = String(options.find);
    const matches = matcher(find);
    const around = Math.max(0, Math.min(10, Number(options.context) || 0));
    const keep = new Set<number>();
    let hits = 0;
    lines.forEach((line, index) => {
      if (!matches(line)) return;
      hits++;
      for (
        let i = Math.max(0, index - around);
        i <= Math.min(lines.length - 1, index + around);
        i++
      )
        keep.add(i);
    });
    shown = [];
    let last = -1;
    for (const index of [...keep].sort((a, b) => a - b)) {
      if (shown.length >= maxLines) break;
      if (last >= 0 && index > last + 1) shown.push("  …");
      shown.push(lines[index] ?? "");
      last = index;
    }
    note = `[${hits} of ${lines.length} lines match ${JSON.stringify(find)}${around ? `, shown with ${around} line(s) around each` : ""}${hits === 0 ? "; try other words, or a snapshot without find" : ""}]`;
  } else if (all.length > maxLines) {
    const keep = new Set<number>();
    for (const wanted of options.text ? [0, 2, 1, 3] : [0, 1, 2, 3]) {
      all.forEach((line, index) => {
        if (line.rank === wanted && keep.size < maxLines) keep.add(index);
      });
    }
    shown = lines.filter((_, index) => keep.has(index));
    const leftOut = (wanted: number) =>
      all.filter((line, index) => line.rank === wanted && !keep.has(index))
        .length;
    note = `[${shown.length} of ${lines.length} lines shown, headings and controls first; left out: ${leftOut(1)} with links, ${leftOut(2)} of plain text. More, with the snapshot options: find:"words", within:<a ref or selector>, text:true, interactive:true, maxLines:${Math.min(MAX_MAX_LINES, maxLines * 2)}. For long text read the element's innerText instead.]`;
  } else {
    shown = lines;
  }
  // Lines whose parents were left out would otherwise start halfway across
  // the page.
  const indent = Math.min(
    ...shown
      .filter((line) => /^\s*[-+~]/.test(line))
      .map((line) => (/^\s*/.exec(line)?.[0] ?? "").length),
    99,
  );
  if (indent > 0 && indent < 99)
    shown = shown.map((line) =>
      line.startsWith(" ".repeat(indent)) ? line.slice(indent) : line,
    );
  return { text: [...shown, ...(note ? [note] : [])].join("\n"), labels };
}
