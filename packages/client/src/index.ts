/**
 * `@thinkite/client` — framework-agnostic access to Thinkite's server for
 * Thinkite frontends (desktop + iOS).
 *
 * No React, no DOM, no Node-only APIs in this entry.
 */

/** Whether a failed read means the session no longer exists, rather than
 *  that the service couldn't be reached. */
export { isPtyNotFoundError, isSessionNotFoundError } from "@opencode/client";
export type {
  IntegrationAttempt,
  IntegrationAttemptStatus,
  IntegrationInfo,
} from "./client.ts";
export {
  type AgentInfo,
  type CommandInfo,
  createClient,
  type CustomProvider,
  OwnServerError,
  type DiffMode,
  type FileDiffInfo,
  type FoundPath,
  type ModelInfo,
  type ModelRef,
  type Client,
  type ClientOptions,
  type EventStreamOptions,
  type MessagePage,
  type SessionPage,
  type OpenCodeClient,
  type OpenCodeEvent,
  type PromptFile,
  type PromptMention,
  type PromptParts,
  type ProviderInfo,
  type ServerInfo,
  type SessionInboxUser,
  type SessionInfo,
  type SessionMessageInfo,
  type SessionRevert,
  type SkillInfo,
  type VcsFileStatus,
  type VcsInfo,
  type Delivery,
} from "./client.ts";
export {
  durableSeq,
  type ServerEvent,
  type ServerEventOf,
  type ServerEventType,
  type SubscribeEventsOptions,
  sessionIDOf,
  subscribeEvents,
} from "./events.ts";
export { mintMessageId } from "./identifier.ts";
export { formatModelRef, parseModelRef, variantLabel } from "./model-ref.ts";
export {
  displayName,
  isFreeModel,
  newestOfFamilies,
  providerRank,
  refOf,
} from "./models.ts";
export {
  applySessionEvent,
  type SessionStatus,
  statusFromEvent,
} from "./session-reducer.ts";
export {
  type ConnectionStatus,
  costWithin,
  createChatStore,
  descendantsOf,
  type FormAnswer,
  isUnread,
  lineageOf,
  type ChatStore,
  type ChatStoreOptions,
  type Paging,
  type Pending,
  rootOf,
} from "./store/store.ts";
export {
  type FileDiff,
  type ToolImage,
  toolDiffs,
  toolImages,
  toolOutput,
  toolSummary,
} from "./tool-format.ts";
export {
  applyTranscriptEvent,
  mergeProjection,
  messageIDFromEvent,
  STREAMING_EVENT_TYPES,
  type TranscriptRows,
  TURN_END_EVENT_TYPES,
  visibleMessages,
} from "./transcript-reducer.ts";
export {
  contextTokens,
  lastAssistantWithUsage,
  type TokenUsage,
} from "./usage.ts";
export {
  accountOf,
  addableOf,
  CHATGPT,
  connectedOf,
  CUSTOM_APIS,
  CUSTOM_NAME,
  customId,
  envDetected,
  isConnected,
  isCustom,
  keySiteOf,
  modelIdsOf,
  nameOf,
  takesChatGpt,
  NEW_CUSTOM,
} from "./providers.ts";
