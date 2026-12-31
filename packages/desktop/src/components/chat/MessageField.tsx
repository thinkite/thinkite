import { t } from "@lingui/core/macro";
import { Editor, Node } from "@tiptap/core";
import { Document } from "@tiptap/extension-document";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import { UndoRedo } from "@tiptap/extensions";
import { closeHistory } from "@tiptap/pm/history";
import {
  Fragment,
  type Node as DocNode,
  type Schema,
  Slice,
} from "@tiptap/pm/model";
import { Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  type Ref,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import { type Mention, splitMentions } from "./composer-parts";

// The composer's text: plain, but for what an `@` pick put in it, which is
// one piece that is deleted, copied and undone whole. A line is a paragraph.
//
// On Tiptap's core alone. Its React package only adds what draws nodes with
// React, which a piece of plain text doesn't need.

const MentionNode = Node.create({
  name: "mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ label: { default: "" } }),
  renderHTML: ({ node }) => [
    "span",
    {
      class:
        "rounded-md bg-accent box-decoration-clone px-1 py-0.5 text-accent-foreground",
    },
    node.attrs["label"] as string,
  ],
});

const Lines = Paragraph.extend({
  addKeyboardShortcuts() {
    return { "Shift-Enter": () => this.editor.commands.splitBlock() };
  },
});

type Mentions = ReadonlyMap<string, Mention>;

function toLines(schema: Schema, text: string, mentions: Mentions): Fragment {
  const node = (type: string) => schema.nodes[type] as DocNode["type"];
  return Fragment.from(
    text.split(/\r\n?|\n/).map((line) =>
      node("paragraph").create(
        null,
        splitMentions(line, mentions.keys()).map((part) =>
          part.isMention
            ? node("mention").create({ label: part.text })
            : schema.text(part.text),
        ),
      ),
    ),
  );
}

/** The text of whole lines. A mention touching a word gets a space there:
 *  only by itself does its text name something. */
export function toText(lines: Fragment): string {
  const texts: string[] = [];
  lines.forEach((line) => {
    let text = "";
    let wasMention = false;
    line.forEach((node) => {
      const isMention = node.type.name === "mention";
      const next = isMention
        ? (node.attrs["label"] as string)
        : (node.text ?? "");
      if ((isMention || wasMention) && /\S$/.test(text) && /^\S/.test(next))
        text += " ";
      text += next;
      wasMention = isMention;
    });
    texts.push(text);
  });
  return texts.join("\n");
}

/** A change of its own in the history: neither what was typed before it nor
 *  what is typed after it is undone with it. */
function dispatchApart(view: EditorView, change: Transaction) {
  view.dispatch(closeHistory(change));
  view.dispatch(closeHistory(view.state.tr));
}

export interface MessageFieldHandle {
  focus: () => void;
  /** Puts what was picked in place of the `length` characters before the
   *  caret, and a space after it. */
  insert: (label: string, length: number, isMention: boolean) => void;
}

export function MessageField({
  ref,
  content,
  mentions,
  isEmpty,
  placeholder,
  listId,
  optionId,
  onChange,
  onCaret,
  onBlur,
  onKeyDown,
  onFiles,
}: {
  ref: Ref<MessageFieldHandle>;
  /** Put in the field, each new object once. */
  content: { text: string };
  mentions: Mentions;
  isEmpty: boolean;
  placeholder: string;
  /** The list of suggestions, while one is open, and the option at hand. */
  listId: string | undefined;
  optionId: string | undefined;
  onChange: (text: string) => void;
  /** The text up to the caret and after it; null while text is selected. */
  onCaret: (around: { before: string; after: string } | null) => void;
  onBlur: () => void;
  /** Not called for keys an input method takes. */
  onKeyDown: (e: KeyboardEvent) => void;
  onFiles: (files: FileList) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor>(null);
  const change = useEffectEvent(onChange);
  const caret = useEffectEvent(onCaret);
  const blur = useEffectEvent(onBlur);
  const keyDown = useEffectEvent(onKeyDown);
  const files = useEffectEvent(onFiles);
  const sliceOf = useEffectEvent(
    (schema: Schema, text: string) =>
      new Slice(toLines(schema, text, mentions), 1, 1),
  );

  useLayoutEffect(() => {
    const field = new Editor({
      element: host.current,
      extensions: [Document, Lines, Text, MentionNode, UndoRedo],
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": t`Message`,
          "aria-autocomplete": "list",
          "data-slot": "input-group-control",
          class:
            "max-h-60 min-h-16 overflow-y-auto p-3 text-base outline-none md:text-sm",
        },
        handleKeyDown: (_, e) => {
          keyDown(e);
          return e.defaultPrevented;
        },
        // Always as plain text, so that code keeps its spaces and lines.
        handlePaste: (view, e) => {
          const data = e.clipboardData;
          if (data === null) return false;
          if (data.files.length > 0) files(data.files);
          else
            dispatchApart(
              view,
              view.state.tr
                .replaceSelection(
                  sliceOf(view.state.schema, data.getData("text/plain")),
                )
                .scrollIntoView(),
            );
          return true;
        },
        // The composer takes dropped files.
        handleDrop: (_, e) => (e.dataTransfer?.files.length ?? 0) > 0,
        clipboardTextParser: (text, _, __, view) =>
          sliceOf(view.state.schema, text),
        clipboardTextSerializer: (slice) => toText(slice.content),
      },
      onBlur: () => blur(),
      onTransaction: ({ editor: { state }, transaction }) => {
        if (transaction.getMeta("preventUpdate")) return;
        if (transaction.docChanged) change(toText(state.doc.content));
        if (!transaction.docChanged && !transaction.selectionSet) return;
        const { empty, from } = state.selection;
        const between = (start: number, end: number) =>
          state.doc.textBetween(start, end, "\n", "\uFFFC");
        caret(
          empty
            ? {
                before: between(0, from),
                after: between(from, state.doc.content.size),
              }
            : null,
        );
      },
    });
    editor.current = field;
    return () => field.destroy();
  }, []);

  const write = useEffectEvent((text: string) => {
    const field = editor.current as Editor;
    const { doc, schema, tr } = field.state;
    if (text === toText(doc.content)) return;
    tr.replaceWith(0, doc.content.size, toLines(schema, text, mentions));
    dispatchApart(
      field.view,
      tr.setSelection(Selection.atEnd(tr.doc)).setMeta("preventUpdate", true),
    );
  });
  useLayoutEffect(() => write(content.text), [content]);

  useLayoutEffect(() => {
    const field = (editor.current as Editor).view.dom;
    const set = (name: string, value: string | undefined) =>
      value === undefined
        ? field.removeAttribute(name)
        : field.setAttribute(name, value);
    set("aria-controls", listId);
    set("aria-activedescendant", optionId);
    set("aria-placeholder", placeholder);
  }, [listId, optionId, placeholder]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => editor.current?.view.focus(),
      insert: (label, length, isMention) => {
        const field = editor.current as Editor;
        const { schema, selection, tr } = field.state;
        const to = selection.from;
        const from = to - length;
        const next = selection.$from.nodeAfter?.text ?? "";
        const piece = isMention
          ? (schema.nodes["mention"] as DocNode["type"]).create({ label })
          : schema.text(label);
        tr.replaceWith(from, to, [
          piece,
          ...(next.startsWith(" ") ? [] : [schema.text(" ")]),
        ]);
        const caretAt = from + piece.nodeSize + 1;
        dispatchApart(
          field.view,
          tr
            .setSelection(TextSelection.create(tr.doc, caretAt))
            .scrollIntoView(),
        );
        field.view.focus();
      },
    }),
    [],
  );

  return (
    <div className="relative w-full">
      <div ref={host} />
      {isEmpty && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-3 top-3 truncate text-base text-muted-foreground md:text-sm"
        >
          {placeholder}
        </div>
      )}
    </div>
  );
}
