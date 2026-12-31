import { Trans, useLingui } from "@lingui/react/macro";
import type { PromptParts } from "@thinkite/client";
import {
  ArrowUpIcon,
  CheckIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import {
  AttachmentAction,
  AttachmentActions,
  AttachmentGroup,
} from "@/components/ui/attachment";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { findModel, inputsOf, useModels, useNeedsKey } from "@/lib/models";
import { addKeyOpen, modelMenuOpen } from "@/lib/prefs";
import { queryClient } from "@/lib/query";
import {
  type Attachment,
  buildParts,
  type Draft,
  IMAGE_TYPES,
  MAX_ATTACHMENT_BYTES,
  type Mention,
  PDF_TYPE,
  parseSlash,
  type QueuedMessage,
  type Token,
  tokenAt,
} from "./composer-parts";
import { FileCard } from "./FileCard";
import { MessageField, type MessageFieldHandle } from "./MessageField";
import { ModelPicker } from "./ModelPicker";
import { optionId, SuggestionList } from "./SuggestionList";
import {
  type Builtin,
  listsQuery,
  type Suggestion,
  useSuggestions,
} from "./use-suggestions";

export interface SendInfo {
  /** During a turn, not after it. */
  isNow: boolean;
  /** What was in the composer, to put back later. */
  draft: Draft;
}

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

let lastAttachment = 0;

async function readFile(file: File): Promise<Attachment> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  lastAttachment += 1;
  return {
    id: `file-${lastAttachment}`,
    name: file.name,
    mime: file.type,
    dataUrl,
  };
}

export function Composer({
  hidden,
  directory,
  isRunning = false,
  model,
  variant,
  onModel,
  draft,
  editing,
  error,
  builtins: ownBuiltins = [],
  history,
  onSend,
  onCommand,
  onCancelEdit,
  onStop,
  children,
}: {
  /** Out of the way of a card; what is typed stays. */
  hidden?: boolean;
  /** The folder `@` searches; null while none is chosen. */
  directory: string | null;
  /** A turn runs: messages wait for its end. */
  isRunning?: boolean;
  /** A `providerID/modelID` ref. */
  model: string | null;
  variant: string;
  onModel: (ref: string, variant: string) => void;
  /** Put in the field, each new object once. */
  draft?: Draft | undefined;
  /** The queued message being edited. */
  editing?: QueuedMessage | undefined;
  /** What went wrong outside the composer. */
  error?: string | null;
  builtins?: readonly Builtin[];
  /** What was sent before, latest first, for ↑ to bring back. */
  history?: () => Draft[];
  /** Reject to have text and files put back. */
  onSend: (text: string, parts: PromptParts, info: SendInfo) => Promise<void>;
  /** Runs a command of the service. */
  onCommand: (
    name: string,
    args: string,
    parts: PromptParts,
    info: SendInfo,
  ) => Promise<void>;
  onCancelEdit?: () => void;
  onStop?: () => void;
  /** On the composer's upper edge. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  // `content` is what the field was last given, `text` what is in it now.
  const [{ text, content }, setField] = useState(() => {
    const text = draft?.text ?? "";
    return { text, content: { text } };
  });
  const setText = (next: string | ((now: string) => string)) =>
    setField((now) => {
      const text = typeof next === "string" ? next : next(now.text);
      return { text, content: { text } };
    });
  const [files, setFiles] = useState<readonly Attachment[]>(draft?.files ?? []);
  // `@…` → what it names. Kept: a mention is only sent while its text is in
  // the message.
  const [mentions, setMentions] = useState<ReadonlyMap<string, Mention>>(
    () => draft?.mentions ?? new Map(),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<MessageFieldHandle>(null);
  const picker = useRef<HTMLInputElement>(null);

  const [seenDraft, setSeenDraft] = useState(draft);
  if (draft !== undefined && draft !== seenDraft) {
    setSeenDraft(draft);
    setText(draft.text);
    setFiles(draft.files);
    setMentions(new Map([...mentions, ...draft.mentions]));
    setProblem(null);
  }
  // While a queued message is edited, what was being typed waits.
  const [stash, setStash] = useState({ text: "", files });
  const [seenEditing, setSeenEditing] = useState<string>();
  if (editing?.id !== seenEditing) {
    setSeenEditing(editing?.id);
    if (seenEditing === undefined) setStash({ text, files });
    setText(editing?.text ?? stash.text);
    setFiles(editing?.files ?? stash.files);
    if (editing) setMentions(new Map([...mentions, ...editing.mentions]));
    setProblem(null);
  }

  useEffect(() => {
    // Once a dialog that closes at the same time has given the focus back.
    const timer = setTimeout(() => input.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [draft, editing?.id]);

  useEffect(() => {
    // Back after a card, which had the focus.
    if (!hidden && document.activeElement === document.body)
      input.current?.focus();
  }, [hidden]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!e.metaKey || e.key.toLowerCase() !== "u") return;
      e.preventDefault();
      picker.current?.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---- files ----

  const needsKey = useNeedsKey() === true;
  const modelInfo = findModel(useModels(), model);
  const reads = inputsOf(modelInfo);
  const accept = [
    ...(reads.image ? IMAGE_TYPES : []),
    ...(reads.pdf ? [PDF_TYPE] : []),
  ];
  const canAttach = accept.length > 0;
  const kinds =
    reads.image && reads.pdf
      ? t`images and PDFs`
      : reads.image
        ? t`images`
        : t`PDFs`;
  const whyNoFiles = needsKey
    ? t`Add a provider first`
    : modelInfo === undefined
      ? t`Choose a model first`
      : t`This model reads text only`;

  async function addFiles(list: Iterable<File>) {
    const picked = [...list];
    const fits = (f: File) =>
      accept.includes(f.type) && f.size <= MAX_ATTACHMENT_BYTES;
    const skipped = picked
      .filter((f) => !fits(f))
      .map((f) => f.name)
      .join(", ");
    const why = canAttach
      ? t`This model reads ${kinds} up to 20 MB`
      : whyNoFiles;
    setProblem(skipped === "" ? null : t`Can't attach ${skipped}. ${why}.`);
    const added = await Promise.all(picked.filter(fits).map(readFile));
    setFiles((now) => [...now, ...added]);
  }

  // ---- suggestions ----

  const builtins: Builtin[] = [
    ...ownBuiltins,
    {
      name: "model",
      description: t`Choose another model`,
      run: () => (needsKey ? addKeyOpen : modelMenuOpen).set(true),
    },
    {
      name: "connect",
      description: t`Add a provider`,
      run: () => addKeyOpen.set(true),
    },
  ];
  const listId = useId();
  const [token, setToken] = useState<Token | null>(null);
  const [active, setActive] = useState(0);
  const suggestions = useSuggestions(directory, token, builtins);
  const isSuggesting = suggestions.length > 0;
  const current = Math.min(active, suggestions.length - 1);

  function readToken(around: { before: string; after: string } | null) {
    const next =
      around === null
        ? null
        : tokenAt(around.before + around.after, around.before.length);
    if (next?.query === token?.query && next?.start === token?.start) return;
    setToken(next);
    setActive(0);
  }

  function pick({ label, mention, builtin }: Suggestion) {
    if (token === null) return;
    setToken(null);
    if (builtin !== undefined) {
      setText("");
      builtin.run();
      return;
    }
    if (mention !== undefined)
      setMentions(new Map([...mentions, [label, mention]]));
    input.current?.insert(label, token.query.length + 1, mention !== undefined);
  }

  // ---- what was sent before ----

  // Which message ↑ brought back; over once its text is changed.
  const recalled = useRef({ index: -1, text: "" });

  /** One message back (1) or forward (-1), as in a shell. */
  function recall(step: 1 | -1): boolean {
    const at = recalled.current.text === text ? recalled.current.index : -1;
    if (at === -1 && (step === -1 || text !== "" || files.length > 0))
      return false;
    const all = history?.() ?? [];
    const index = Math.min(at + step, all.length - 1);
    if (index === at) return at !== -1;
    const back = all[index] ?? { text: "", files: [], mentions };
    recalled.current = { index, text: back.text };
    setText(back.text);
    setFiles(back.files);
    setMentions(new Map([...mentions, ...back.mentions]));
    setProblem(null);
    setToken(null);
    return true;
  }

  // ---- sending ----

  const isEditing = editing !== undefined;
  const canSend =
    !needsKey && directory !== null && (text.trim() !== "" || files.length > 0);
  const showStop = isRunning && !canSend && !isEditing;
  const canSendNow = isEditing || (isRunning && canSend);
  const primary = showStop
    ? t`Stop`
    : isEditing
      ? t`Save`
      : isRunning
        ? t`Queue`
        : t`Send`;

  function submit(isNow = false) {
    if (!canSend || directory === null) return;
    const sent: Draft = { text, files: [...files], mentions };
    const message = text.trim();
    const slash = isEditing ? null : parseSlash(message);
    const builtin =
      slash?.args === ""
        ? builtins.find((b) => b.name === slash.name)
        : undefined;
    if (builtin !== undefined) {
      setText("");
      builtin.run();
      return;
    }
    const unreadable = files
      .filter((f) => !(f.mime === PDF_TYPE ? reads.pdf : reads.image))
      .map((f) => f.name);
    if (unreadable.length > 0) {
      setProblem(
        t`This model can't read ${unreadable.join(", ")}. Remove it or switch models.`,
      );
      return;
    }
    setProblem(null);
    setToken(null);
    // An edit ends with the page's word for it.
    if (!isEditing) {
      setText("");
      setFiles([]);
    }
    const info = { isNow, draft: sent };
    const parts = (body: string) =>
      buildParts(body, mentions, directory, sent.files);
    void (async () => {
      // A `/name` the service doesn't know is a plain message.
      const commands =
        slash === null
          ? []
          : await queryClient
              .ensureQueryData(listsQuery(directory))
              .then((lists) => lists.commands)
              .catch(() => []);
      await (slash !== null && commands.some((c) => c.name === slash.name)
        ? onCommand(slash.name, slash.args, parts(slash.args), info)
        : onSend(message, parts(message), info));
    })().catch((err: unknown) => {
      setProblem(messageOf(err));
      if (isEditing) return;
      setText((now) => (now === "" ? sent.text : `${sent.text}\n\n${now}`));
      setFiles((now) => [...sent.files, ...now]);
    });
  }

  function onKeyDown(e: KeyboardEvent) {
    if (isSuggesting) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step !== undefined) {
        e.preventDefault();
        setActive((current + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(suggestions[current] as Suggestion);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setToken(null);
        return;
      }
    }
    const back = { ArrowUp: 1 as const, ArrowDown: -1 as const }[e.key];
    if (
      back !== undefined &&
      !isEditing &&
      !(e.shiftKey || e.metaKey || e.altKey || e.ctrlKey) &&
      recall(back)
    )
      e.preventDefault();
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit(canSendNow && e.metaKey);
    }
    if (e.key === "Escape" && isEditing) onCancelEdit?.();
  }

  const shownProblem = problem ?? error ?? null;
  return (
    <div
      hidden={hidden}
      className="mx-auto flex w-full max-w-3xl flex-col p-4 [[hidden]]:hidden"
    >
      {children}
      <div className="relative">
        {isSuggesting && (
          <SuggestionList
            id={listId}
            suggestions={suggestions}
            active={current}
            onActive={setActive}
            onPick={pick}
          />
        )}
        <InputGroup
          className="relative border-border bg-card shadow-[0_2px_8px] shadow-black/4"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void addFiles(e.dataTransfer.files);
          }}
        >
          {shownProblem !== null && (
            <InputGroupAddon align="block-start">
              <ErrorLine message={shownProblem} />
            </InputGroupAddon>
          )}
          {files.length > 0 && (
            <InputGroupAddon align="block-start">
              <AttachmentGroup>
                {files.map((file) => (
                  <FileCard
                    key={file.id}
                    name={file.name}
                    image={file.mime === PDF_TYPE ? undefined : file.dataUrl}
                  >
                    <AttachmentActions>
                      <AttachmentAction
                        aria-label={t`Remove ${file.name}`}
                        onClick={() => {
                          setFiles(files.filter((f) => f !== file));
                          setProblem(null);
                        }}
                      >
                        <XIcon />
                      </AttachmentAction>
                    </AttachmentActions>
                  </FileCard>
                ))}
              </AttachmentGroup>
            </InputGroupAddon>
          )}
          <MessageField
            ref={input}
            content={content}
            mentions={mentions}
            isEmpty={text === ""}
            placeholder={
              needsKey
                ? t`Add a provider to start`
                : isRunning
                  ? t`Queue a message`
                  : t`Ask anything, / for commands, @ for context`
            }
            listId={isSuggesting ? listId : undefined}
            optionId={isSuggesting ? optionId(listId, current) : undefined}
            onChange={(next) => {
              setField((now) => ({ ...now, text: next }));
              setProblem(null);
            }}
            onCaret={readToken}
            onBlur={() => setToken(null)}
            onKeyDown={onKeyDown}
            onFiles={(files) => void addFiles(files)}
          />
          <InputGroupAddon align="block-end">
            <Tooltip>
              <TooltipTrigger
                render={
                  <InputGroupButton
                    size="icon-sm"
                    variant="outline"
                    className="rounded-full aria-disabled:opacity-50"
                    aria-label={t`Add files and images`}
                    // The reason shows on hover.
                    disabled={!canAttach}
                    focusableWhenDisabled
                    onClick={() => picker.current?.click()}
                  />
                }
              >
                <PlusIcon />
              </TooltipTrigger>
              <TooltipContent>
                {canAttach ? (
                  <>
                    <Trans>Add {kinds}</Trans> <Kbd>⌘U</Kbd>
                  </>
                ) : (
                  whyNoFiles
                )}
              </TooltipContent>
            </Tooltip>
            {needsKey ? (
              <InputGroupButton
                size="sm"
                variant="outline"
                onClick={() => addKeyOpen.set(true)}
              >
                <Trans>Add provider</Trans>
              </InputGroupButton>
            ) : (
              <ModelPicker
                value={model}
                variant={variant}
                onChange={(ref, next) => {
                  onModel(ref, next);
                  setProblem(null);
                }}
              />
            )}
            <div className="ml-auto flex items-center gap-2">
              {canSendNow && (
                <InputGroupButton
                  size="sm"
                  disabled={!canSend}
                  onClick={() => submit(true)}
                >
                  <Trans>Send now</Trans>{" "}
                  <Kbd className="max-md:hidden">⌘↩</Kbd>
                </InputGroupButton>
              )}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      size="icon-sm"
                      variant="default"
                      aria-label={primary}
                      disabled={!showStop && !canSend}
                      className="rounded-full"
                      onClick={showStop ? onStop : () => submit()}
                    />
                  }
                >
                  {showStop ? (
                    <SquareIcon className="fill-current" />
                  ) : isEditing ? (
                    <CheckIcon />
                  ) : (
                    <ArrowUpIcon />
                  )}
                </TooltipTrigger>
                <TooltipContent>
                  {primary} {!showStop && <Kbd>↩</Kbd>}
                </TooltipContent>
              </Tooltip>
            </div>
          </InputGroupAddon>
        </InputGroup>
      </div>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        accept={accept.join(",")}
        disabled={!canAttach}
        onChange={(e) => {
          void addFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
    </div>
  );
}
