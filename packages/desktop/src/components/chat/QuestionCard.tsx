import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { FormAnswer } from "@thinkite/client";
import { type useForms, useReplying } from "@thinkite/client/react";
import { ChevronLeftIcon, ExternalLinkIcon } from "lucide-react";
import { type MouseEvent, useRef, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { Button } from "@/components/ui/button";
import {
  Questionnaire,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@/components/ui/questionnaire";
import { chatStore } from "@/lib/client";

type FormInfo = ReturnType<typeof useForms>[number];
type Field = FormInfo["fields"][number];

const optionsOf = (field: Field) =>
  field.type === "boolean"
    ? [
        { value: "yes", label: t`Yes`, description: undefined },
        { value: "no", label: t`No`, description: undefined },
      ]
    : field.type === "string" || field.type === "multiselect"
      ? (field.options ?? [])
      : [];

const isNumber = (field: Field) =>
  field.type === "number" || field.type === "integer";

/** Whether an answer can be typed. */
const isOpen = (field: Field) =>
  isNumber(field) ||
  ((field.type === "string" || field.type === "multiselect") &&
    (optionsOf(field).length === 0 || field.custom === true));

/** The answer the form's data holds; a skipped question is left out. */
export function answerFrom(
  fields: readonly Field[],
  valuesOf: (key: string) => string[],
): FormAnswer {
  const answer: FormAnswer = {};
  for (const field of fields) {
    if (field.type === "external") continue;
    const values = valuesOf(field.key).filter((v) => v.trim() !== "");
    const [first] = values;
    if (first === undefined) {
      if (field.default !== undefined) answer[field.key] = field.default;
    } else if (field.type === "multiselect") answer[field.key] = values;
    else if (field.type === "boolean") answer[field.key] = first === "yes";
    else answer[field.key] = isNumber(field) ? Number(first) : first;
  }
  return answer;
}

/** What the agent asks, one question at a time. Each is answered or skipped
 *  before the answers go. */
export function QuestionCard({ form }: { form: FormInfo }) {
  const { t } = useLingui();
  const fields = form.fields.filter((f) => !("hidden" in f && f.hidden));
  const names = fields.map((f) => f.key);
  const [current, setCurrent] = useState(names[0] ?? "");
  const [answered, setAnswered] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const isReplying = useReplying(chatStore, form.id);
  const element = useRef<HTMLFormElement>(null);

  const settle = (reply: Promise<void>) => {
    setError(null);
    reply.catch((err: unknown) => {
      console.warn("[question] answer failed:", err);
      setError(t`Couldn't send your answers. Try again.`);
    });
  };

  // A click on an only choice goes on by itself; the keyboard's moves
  // between choices come as clicks too, with no `detail`.
  function pick(e: MouseEvent<HTMLElement>, index: number) {
    if (e.detail === 0 || fields[index]?.type === "multiselect") return;
    const next = names[index + 1];
    // Time to see what was chosen.
    setTimeout(() => {
      if (next !== undefined) setCurrent(next);
      else element.current?.requestSubmit();
    }, 150);
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 p-4">
      {error !== null && <ErrorLine message={error} />}
      <Questionnaire
        ref={element}
        inert={isReplying}
        className="rounded-2xl border bg-card p-2 text-sm shadow-[0_2px_8px] shadow-black/4"
        item={current}
        onItemChange={setCurrent}
        items={fields.map((field) => ({
          name: field.key,
          required: false,
          choices: optionsOf(field).map(({ value }) => ({ value })),
        }))}
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const answer = answerFrom(form.fields, (key) =>
            data.getAll(key).map(String),
          );
          // It can't do without some of them.
          const isRefused = fields.some(
            (f) => "required" in f && f.required && !(f.key in answer),
          );
          settle(
            isRefused
              ? chatStore.cancelForm(form)
              : chatStore.replyForm(form, answer),
          );
        }}
      >
        {fields.map((field, i) => {
          const options = optionsOf(field);
          return (
            <QuestionnaireItem
              key={field.key}
              name={field.key}
              multiple={field.type === "multiselect"}
              required={false}
              className="relative gap-1"
              onStatusChange={(status) =>
                setAnswered((all) => ({
                  ...all,
                  [field.key]: status === "answered",
                }))
              }
            >
              <QuestionnaireTitle className="mb-0! px-2 pt-1 pb-0.5 text-sm">
                {field.description ?? field.title ?? form.title}
              </QuestionnaireTitle>
              {field.type === "external" && (
                <Button
                  size="sm"
                  variant="outline"
                  className="mx-2 my-1 self-start"
                  nativeButton={false}
                  render={
                    <a href={field.url} target="_blank" rel="noreferrer" />
                  }
                >
                  <Trans>Open {URL.parse(field.url)?.host ?? "link"}</Trans>{" "}
                  <ExternalLinkIcon />
                </Button>
              )}
              <QuestionnaireChoices className="gap-0">
                {options.map(({ value, label, description }) => (
                  <QuestionnaireChoice
                    key={value}
                    value={value}
                    className="min-h-0 gap-2.5 rounded-xl border-transparent px-2 py-1.5 hover:bg-muted data-checked:border-transparent data-checked:bg-muted"
                    onClick={(e) => pick(e, i)}
                  >
                    <span>
                      {label}
                      {description && (
                        <QuestionnaireChoiceDescription className="ml-2">
                          {description}
                        </QuestionnaireChoiceDescription>
                      )}
                    </span>
                  </QuestionnaireChoice>
                ))}
              </QuestionnaireChoices>
              <div className="flex items-center justify-end gap-1">
                {isOpen(field) && (
                  <QuestionnaireInput
                    type={isNumber(field) ? "number" : "text"}
                    aria-label={
                      isNumber(field)
                        ? t`Enter a number`
                        : t`Write your own answer`
                    }
                    placeholder={
                      isNumber(field)
                        ? t`Enter a number`
                        : options.length > 0
                          ? t`Or write your own`
                          : t`Write your answer`
                    }
                    className="min-h-0 border-0 bg-transparent px-2 focus-visible:ring-0"
                  />
                )}
                {fields.length > 1 && (
                  <>
                    <QuestionnairePrevious
                      variant="ghost"
                      size="icon-sm"
                      className="min-h-0 text-muted-foreground"
                      aria-label={t`Previous`}
                    >
                      <ChevronLeftIcon />
                    </QuestionnairePrevious>
                    <span className="px-1 text-muted-foreground tabular-nums">
                      {i + 1}/{fields.length}
                    </span>
                  </>
                )}
                {field.type === "external" ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => settle(chatStore.cancelForm(form))}
                    >
                      <Trans>Cancel</Trans>
                    </Button>
                    {/* Nothing to fill in: to the form it is a skip. */}
                    <QuestionnaireSkip size="sm" className="min-h-0">
                      <Trans>Done</Trans>
                    </QuestionnaireSkip>
                  </>
                ) : (
                  <>
                    <QuestionnaireSkip
                      variant="ghost"
                      size="sm"
                      className="min-h-0"
                    >
                      <Trans>Skip</Trans>
                    </QuestionnaireSkip>
                    <QuestionnaireNext
                      size="sm"
                      className="min-h-0"
                      disabled={!answered[field.key]}
                    >
                      <Trans>Next</Trans>
                    </QuestionnaireNext>
                    <QuestionnaireSubmit
                      size="sm"
                      className="min-h-0"
                      disabled={!answered[field.key]}
                    >
                      <Trans>Submit</Trans>
                    </QuestionnaireSubmit>
                  </>
                )}
              </div>
            </QuestionnaireItem>
          );
        })}
      </Questionnaire>
    </div>
  );
}
