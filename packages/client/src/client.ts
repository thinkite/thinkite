/**
 * Framework-agnostic client of Thinkite's server for its frontends.
 *
 * Thin wrapper over the published `@opencode/client` promise entry (exact
 * pin in `package.json`; Thinkite's server speaks the same interface) plus the few helpers the UI and
 * the store needs.
 *
 * Runtime constraints (the phone reuses this on Hermes): no
 * `node:*` imports, no DOM-only globals beyond what Expo provides (`fetch`,
 * `ReadableStream`, `TextDecoder`), no `Buffer`. The promise entry itself
 * only needs `fetch` + streaming bodies (verified: 32 KB browser bundle,
 * no `effect` at runtime).
 */

import {
  type AgentInfo,
  type CommandInfo,
  type FileDiffInfo,
  type FormAnswer,
  type IntegrationAttempt,
  type IntegrationAttemptStatus,
  type IntegrationInfo,
  isSessionNotFoundError,
  type ModelInfo,
  type ModelRef,
  OpenCode,
  type OpenCodeClient,
  type OpenCodeEvent,
  type PermissionReplyInput,
  type ProviderInfo,
  type ServerInfo,
  type SessionInboxUser,
  type SessionInfo,
  type SessionMessageInfo,
  type SessionRevert,
  type SkillInfo,
  type VcsFileStatus,
  type VcsInfo,
} from "@opencode/client";

export type {
  AgentInfo,
  CommandInfo,
  FileDiffInfo,
  FormAnswer,
  IntegrationAttempt,
  IntegrationAttemptStatus,
  IntegrationInfo,
  ModelInfo,
  ModelRef,
  OpenCodeClient,
  OpenCodeEvent,
  ProviderInfo,
  ServerInfo,
  SessionInboxUser,
  SessionInfo,
  SessionMessageInfo,
  SessionRevert,
  SkillInfo,
  VcsFileStatus,
  VcsInfo,
};

/** Which changes a diff covers: uncommitted (working tree against HEAD) or
 *  everything the branch changed since it left the default branch. */
export type DiffMode = "working" | "branch";

/** A form's answers as the UI holds them (lists may be readonly). */
export type FormInput = Readonly<
  Record<string, string | number | boolean | readonly string[]>
>;

/** The service's own shape for the same answers. */
const formAnswer = (answer: FormInput): FormAnswer =>
  Object.fromEntries(
    Object.entries(answer).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]),
  ) as FormAnswer;

export interface ClientOptions {
  /** The server's origin; a path on it is dropped. */
  baseUrl: string;
  /** Defaults to the global `fetch`. The desktop's finds the server, the
   *  phone's goes through iroh. */
  fetch?: typeof globalThis.fetch;
  /** Basic-auth password, unless `fetch` sees to it. Username is always
   *  `opencode`. */
  password?: string;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
}

/**
 * A file sent with a prompt. A `data:` URI is stored inline on the user
 * message (how the phone sends photos); a path or `file:` URI is read by
 * the service.
 */
export interface PromptFile {
  uri: string;
  name?: string;
  /** Where the prompt text names it (`@path`), for files picked from @. */
  mention?: PromptMention;
}

/** A span of the prompt text that names an attachment, such as `@General`. */
export interface PromptMention {
  start: number;
  end: number;
  text: string;
}

/** What a prompt or a command carries besides its text. */
/** When a message sent during a turn is read: "steer" after the step at
 *  hand, "queue" once the turn is over. */
export type Delivery = "steer" | "queue";

export interface PromptParts {
  files?: readonly PromptFile[];
  /** Subagents named with @. */
  agents?: readonly { name: string; mention?: PromptMention }[];
  /** Skills named with @. */
  skills?: readonly { id: string; mention?: PromptMention }[];
}

/** A path a file search matched, relative to the directory searched. */
export interface FoundPath {
  path: string;
  type: "file" | "directory";
}

export interface SessionPage {
  sessions: SessionInfo[];
  nextCursor?: string;
}

export interface MessagePage {
  /** Server order for the call: newest first on the first page
   *  (`order: "desc"`), continuing older along `nextCursor`. */
  messages: SessionMessageInfo[];
  nextCursor?: string;
}

export interface EventStreamOptions {
  signal: AbortSignal;
  /** Fires on every received chunk, keepalive comments included. */
  onActivity?: () => void;
}

export interface Client {
  /** Raw generated client escape hatch. */
  readonly raw: OpenCodeClient;
  readonly baseUrl: string;

  /** Version and identity of the attached service. */
  info(): Promise<ServerInfo>;
  listSessions(opts?: {
    directory?: string;
    /** Only those with this in their title, in upper or lower case. */
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<SessionPage>;
  createSession(opts: {
    directory: string;
    title?: string;
    model?: ModelRef;
    agent?: string;
  }): Promise<SessionInfo>;
  getSession(sessionID: string): Promise<SessionInfo>;
  /** The sessions a session's subagents ran in, archived ones included,
   *  every page of them. */
  listChildren(parentID: string): Promise<SessionInfo[]>;
  /** Idempotent: an already-deleted session resolves. */
  deleteSession(sessionID: string): Promise<void>;
  renameSession(sessionID: string, title: string): Promise<void>;
  /** Archived sessions keep their history but leave `listSessions`. */
  archiveSession(sessionID: string): Promise<void>;
  /** One page of the `session_message` projection — the only history
   *  source on a local service (no durable event replay, see the 4a
   *  report). A cursor cannot be combined with `order`, so the first page
   *  asks for `desc` and later pages pass only the cursor. */
  listMessages(
    sessionID: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<MessagePage>;
  /** Admit one input. Pass a client-minted `msg_*` `id` so the durable
   *  `session.inbox.enqueued` event (and the projection row) carry it and
   *  the optimistic user bubble reconciles by key. */
  prompt(
    sessionID: string,
    text: string,
    opts?: { id?: string; delivery?: Delivery } & PromptParts,
  ): Promise<SessionInboxUser>;
  /** The messages sent but not in the conversation yet, in order. */
  listInbox(sessionID: string): Promise<SessionInboxUser[]>;
  /** Have a waiting message delivered another way than it was sent. */
  redeliver(
    sessionID: string,
    messageID: string,
    delivery: Delivery,
  ): Promise<void>;
  /** Take back a waiting message. */
  withdraw(sessionID: string, messageID: string): Promise<void>;
  /** Run a command the service defines (`/review …`); `text` is its arguments. */
  command(
    sessionID: string,
    name: string,
    text: string,
    parts?: PromptParts,
  ): Promise<void>;
  /** Summarize the session to free context. */
  compact(sessionID: string): Promise<void>;
  interrupt(sessionID: string): Promise<void>;
  /** Resolves once the session's work has settled; at once when idle. */
  wait(sessionID: string): Promise<void>;
  /**
   * Rewind to just before user message `messageID`: it and everything after
   * it are hidden and the files the later turns changed are put back. The
   * next prompt makes it final; `unrevert` takes it back. Fails while busy.
   */
  revert(sessionID: string, messageID: string): Promise<SessionRevert>;
  unrevert(sessionID: string): Promise<void>;
  /** A new session with the history before `before` (all of it without). */
  fork(sessionID: string, before?: string): Promise<SessionInfo>;
  switchModel(sessionID: string, model: ModelRef): Promise<void>;
  /** Foreground drains owned by the service — sessions absent are idle. A
   *  resume-time seed (startup, every `server.connected`); turn state
   *  otherwise comes from `session.execution.*` events. */
  activeSessionIDs(): Promise<Set<string>>;
  listProviders(directory?: string): Promise<ProviderInfo[]>;
  listModels(directory?: string): Promise<ModelInfo[]>;
  /** The model a session in `directory` runs on when it names none: the
   *  project's configured model, else the user's. */
  defaultModel(directory?: string): Promise<ModelRef | undefined>;
  listAgents(directory?: string): Promise<AgentInfo[]>;
  listCommands(directory?: string): Promise<CommandInfo[]>;
  listSkills(directory?: string): Promise<SkillInfo[]>;
  /** The version control `directory` is under: its provider ("git") and
   *  current and default branch; neither is set outside a repository. */
  vcs(directory: string): Promise<VcsInfo>;
  /** Changed files in the working tree with their line counts (binary
   *  files count 0); empty outside a repository. */
  vcsStatus(directory: string): Promise<VcsFileStatus[]>;
  /** One patch per changed file, with `context` unchanged lines around
   *  each change (git's default when unset). */
  vcsDiff(
    directory: string,
    mode: DiffMode,
    context?: number,
  ): Promise<FileDiffInfo[]>;
  /** Fuzzy path search under `directory`, files and directories alike. */
  findFiles(
    directory: string,
    query: string,
    limit?: number,
  ): Promise<FoundPath[]>;
  /** A file that a reply names, by the URL written there: its path, absolute
   *  or in `directory`. */
  readFile(url: string, directory: string): Promise<Response>;
  /** Every provider the service can connect: how (methods) and what is
   *  connected now (connections; the active credential first). */
  listIntegrations(): Promise<IntegrationInfo[]>;
  /** Store an API key; `answer` fills the method's form, if it has one.
   *  It takes the place of the one that the provider had. */
  connectKey(
    integrationID: string,
    key: string,
    answer?: FormInput,
    label?: string,
  ): Promise<void>;
  /** Add a provider by its address, or change one added this way. The service
   *  asks the address first and rejects a wrong one, or a wrong key. Only
   *  Thinkite's own server has this. */
  saveCustomProvider(id: string, provider: CustomProvider): Promise<void>;
  removeCustomProvider(id: string): Promise<void>;
  /** What was saved for one added by its address, without its key. */
  customProvider(id: string): Promise<Omit<CustomProvider, "key">>;
  /** Switch an MCP server on or off for good, in the settings file that has
   *  it: what is in every project changes for all of them. `directory` is
   *  where it was listed. Only Thinkite's own server has this. */
  switchMcpServer(
    name: string,
    isOn: boolean,
    directory: string | null,
  ): Promise<void>;
  /** Use credentials found outside Thinkite (an AWS profile, gcloud). */
  connectExternal(
    integrationID: string,
    methodID: string,
    answer?: FormInput,
  ): Promise<void>;
  /** Start a sign-in: open `url`; mode "auto" finishes on its own (poll
   *  `oauthStatus`), mode "code" needs the code the page shows. */
  startOAuth(
    integrationID: string,
    methodID: string,
    answer?: FormInput,
  ): Promise<IntegrationAttempt>;
  oauthStatus(
    integrationID: string,
    attemptID: string,
  ): Promise<IntegrationAttemptStatus>;
  completeOAuth(
    integrationID: string,
    attemptID: string,
    code?: string,
  ): Promise<void>;
  cancelOAuth(integrationID: string, attemptID: string): Promise<void>;
  removeCredential(credentialID: string): Promise<void>;
  replyPermission(
    sessionID: string,
    requestID: string,
    decision: PermissionReplyInput["decision"],
    message?: string,
  ): Promise<void>;
  /**
   * The global `/api/event` stream. One connection per client, fanned out
   * to every subscriber (`SharedEvents` inside `@opencode/client`); the
   * first event of every (re)connection is `server.connected`. No
   * reconnect inside — see `subscribeEvents` in `events.ts`.
   */
  events(opts: EventStreamOptions): AsyncIterable<OpenCodeEvent>;
}

/** A provider the user describes: a relay, or a server of their own. */
export interface CustomProvider {
  name: string;
  /** What the address speaks. */
  api: "chat-completions" | "responses" | "messages" | "generate-content";
  url: string;
  /** Left out: the stored key stays. */
  key?: string;
  /** Model IDs; empty: all that the address lists, which the service reads
   *  again now and then. */
  models: string[];
}

export class OwnServerError extends Error {
  /** "models" when the address has no list of them, so they must be named. */
  readonly field: string | undefined;

  constructor(message: string, field?: string) {
    super(message);
    this.name = "OwnServerError";
    this.field = field;
  }
}

function base64(input: string): string {
  // `btoa` exists in browsers, Electron, Node ≥ 16 and Hermes/Expo.
  return btoa(input);
}

export function createClient(options: ClientOptions): Client {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const headers: Record<string, string> = { ...options.headers };
  if (options.password !== undefined) {
    headers.authorization = `Basic ${base64(`opencode:${options.password}`)}`;
  }
  const raw = OpenCode.make({
    baseUrl,
    fetch: fetchImpl,
    headers,
  });

  const location = (directory?: string) =>
    directory === undefined ? {} : { location: { directory } };

  /** Calls what only Thinkite's own server has. */
  const own = async (method: string, path: string, body?: object) => {
    const reply = await fetchImpl(`${baseUrl}/api/experimental/${path}`, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (reply.ok) return reply;
    const problem = (await reply.json().catch(() => null)) as {
      message?: string;
      field?: string;
    } | null;
    throw new OwnServerError(
      problem?.message ?? `The server answered ${reply.status}.`,
      problem?.field,
    );
  };
  const providerPath = (id: string) => `provider/${encodeURIComponent(id)}`;

  return {
    raw,
    baseUrl,

    info() {
      return raw.server.info();
    },

    async listSessions(opts = {}) {
      const page = await raw.session.list({
        ...(opts.directory !== undefined ? { directory: opts.directory } : {}),
        ...(opts.search !== undefined ? { search: opts.search } : {}),
        // Root sessions only: subagent sessions belong under their parent.
        parentID: null,
        // The service lists archived sessions too unless asked not to.
        archived: false,
        limit: opts.limit ?? 100,
        ...(opts.cursor !== undefined
          ? { cursor: opts.cursor }
          : { order: "desc" as const }),
      });
      return { sessions: page.data, nextCursor: page.cursor.next ?? undefined };
    },

    createSession(opts) {
      return raw.session.create({
        location: { directory: opts.directory },
        ...(opts.title !== undefined ? { title: opts.title } : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
      });
    },

    async listIntegrations() {
      return (await raw.integration.list()).data;
    },

    async connectKey(integrationID, key, answer, label) {
      await raw.integration.connect.key({
        integrationID,
        key,
        ...(answer !== undefined ? { answer: formAnswer(answer) } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    },

    async saveCustomProvider(id, provider) {
      await own("PUT", providerPath(id), provider);
    },

    async removeCustomProvider(id) {
      await own("DELETE", providerPath(id));
    },

    async customProvider(id) {
      const reply = await own("GET", providerPath(id));
      return (await reply.json()) as Omit<CustomProvider, "key">;
    },

    async switchMcpServer(name, isOn, directory) {
      const at =
        directory === null
          ? ""
          : `?location[directory]=${encodeURIComponent(directory)}`;
      await own("PATCH", `mcp/${encodeURIComponent(name)}${at}`, {
        disabled: !isOn,
      });
    },

    async connectExternal(integrationID, methodID, answer) {
      await raw.integration.connect.external({
        integrationID,
        methodID,
        ...(answer !== undefined ? { answer: formAnswer(answer) } : {}),
      });
    },

    async startOAuth(integrationID, methodID, answer) {
      return (
        await raw.integration.oauth.connect({
          integrationID,
          methodID,
          ...(answer !== undefined ? { answer: formAnswer(answer) } : {}),
        })
      ).data;
    },

    async oauthStatus(integrationID, attemptID) {
      return (await raw.integration.oauth.status({ integrationID, attemptID }))
        .data;
    },

    async completeOAuth(integrationID, attemptID, code) {
      await raw.integration.oauth.complete({
        integrationID,
        attemptID,
        ...(code !== undefined ? { code } : {}),
      });
    },

    async cancelOAuth(integrationID, attemptID) {
      await raw.integration.oauth.cancel({ integrationID, attemptID });
    },

    async removeCredential(credentialID) {
      await raw.credential.remove({ credentialID });
    },

    async renameSession(sessionID, title) {
      await raw.session.update({ sessionID, title });
    },

    async archiveSession(sessionID) {
      await raw.session.update({ sessionID, archived: true });
    },

    getSession(sessionID) {
      return raw.session.get({ sessionID });
    },

    async listChildren(parentID) {
      const out: SessionInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await raw.session.list({
          parentID,
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        out.push(...page.data);
        cursor = page.cursor.next ?? undefined;
      } while (cursor !== undefined);
      return out;
    },

    async deleteSession(sessionID) {
      try {
        await raw.session.remove({ sessionID });
      } catch (err) {
        if (isSessionNotFoundError(err)) return;
        throw err;
      }
    },

    async listMessages(sessionID, opts = {}) {
      const page = await raw.message.list({
        sessionID,
        limit: opts.limit ?? 100,
        ...(opts.cursor !== undefined
          ? { cursor: opts.cursor }
          : { order: "desc" as const }),
      });
      return { messages: page.data, nextCursor: page.cursor.next ?? undefined };
    },

    prompt(sessionID, text, opts = {}) {
      return raw.session.prompt({
        sessionID,
        text,
        ...(opts.id !== undefined ? { id: opts.id } : {}),
        ...(opts.delivery !== undefined ? { delivery: opts.delivery } : {}),
        ...nonEmptyParts(opts),
      });
    },

    async listInbox(sessionID) {
      const items = await raw.session.inbox.list({ sessionID });
      return items.filter((item) => item.type === "user");
    },

    async redeliver(sessionID, inboxID, delivery) {
      await raw.session.inbox.update({ sessionID, inboxID, delivery });
    },

    async withdraw(sessionID, inboxID) {
      await raw.session.inbox.cancel({ sessionID, inboxID });
    },

    async command(sessionID, name, text, parts = {}) {
      await raw.session.command({
        sessionID,
        name,
        text,
        ...nonEmptyParts(parts),
      });
    },

    async compact(sessionID) {
      await raw.session.compact({ sessionID });
    },

    async interrupt(sessionID) {
      await raw.session.interrupt({ sessionID });
    },

    async wait(sessionID) {
      await raw.session.wait({ sessionID });
    },

    revert(sessionID, messageID) {
      return raw.session.revert.stage({ sessionID, messageID });
    },

    async unrevert(sessionID) {
      await raw.session.revert.clear({ sessionID });
    },

    fork(sessionID, before) {
      return raw.session.fork({
        sessionID,
        ...(before !== undefined ? { before } : {}),
      });
    },

    async switchModel(sessionID, model) {
      await raw.session.switchModel({ sessionID, model });
    },

    async activeSessionIDs() {
      const active = await raw.session.active();
      return new Set(Object.keys(active));
    },

    async listProviders(directory) {
      return (await raw.provider.list(location(directory))).data;
    },

    async listModels(directory) {
      return (await raw.model.list(location(directory))).data;
    },

    async defaultModel(directory) {
      const m = (await raw.model.default(location(directory))).data;
      return m ? { providerID: m.providerID, id: m.id } : undefined;
    },

    async listAgents(directory) {
      return (await raw.agent.list(location(directory))).data;
    },

    async listCommands(directory) {
      return (await raw.command.list(location(directory))).data;
    },

    async listSkills(directory) {
      return (await raw.skill.list(location(directory))).data;
    },

    async vcs(directory) {
      return (await raw.vcs.get({ location: { directory } })).data;
    },

    async vcsStatus(directory) {
      return (await raw.vcs.status({ location: { directory } })).data;
    },

    async vcsDiff(directory, mode, context) {
      return (
        await raw.vcs.diff({
          location: { directory },
          mode,
          ...(context !== undefined ? { context } : {}),
        })
      ).data;
    },

    async findFiles(directory, query, limit) {
      const found = await raw.file.find({
        location: { directory },
        query,
        ...(limit !== undefined ? { limit } : {}),
      });
      return found.data;
    },

    async readFile(url, directory) {
      // The server reads only in the folder that it is told.
      const path = decodeURIComponent(url);
      const cut = path.startsWith("/") ? path.lastIndexOf("/") + 1 : 0;
      const folder = encodeURIComponent(path.slice(0, cut) || directory);
      const name = path.slice(cut).split("/").map(encodeURIComponent).join("/");
      const reply = await fetchImpl(
        `${baseUrl}/api/fs/read/${name}?location%5Bdirectory%5D=${folder}`,
        { headers },
      );
      if (!reply.ok) throw new Error(`The server answered ${reply.status}.`);
      return reply;
    },

    async replyPermission(sessionID, requestID, decision, message) {
      await raw.permission.reply({
        sessionID,
        requestID,
        decision,
        ...(message !== undefined ? { message } : {}),
      });
    },

    events(opts) {
      return raw.event.subscribe({
        signal: opts.signal,
        ...(opts.onActivity !== undefined
          ? { onActivity: opts.onActivity }
          : {}),
      });
    },
  };
}

/** The parts that have entries; the service's lists may not be empty-but-present. */
function nonEmptyParts(parts: PromptParts): PromptParts {
  return {
    ...(parts.files?.length ? { files: parts.files } : {}),
    ...(parts.agents?.length ? { agents: parts.agents } : {}),
    ...(parts.skills?.length ? { skills: parts.skills } : {}),
  };
}
