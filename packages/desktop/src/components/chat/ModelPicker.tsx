import { Menu } from "@base-ui/react/menu";
import { Trans, useLingui } from "@lingui/react/macro";
import { useSelector } from "@tanstack/react-store";
import {
  type ModelInfo,
  variantLabel,
  displayName,
  newestOfFamilies,
  providerRank,
  refOf,
} from "@thinkite/client";
import { CheckIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SearchMenuContent } from "@/components/SearchMenu";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InputGroupButton } from "@/components/ui/input-group";
import { findModel, isVisible, useModels } from "@/lib/models";
import { modelMenuOpen, prefs, updatePrefs } from "@/lib/prefs";

/** No variant: the model's own setting. */
export const DEFAULT_VARIANT = "default";

const RECENT_MAX = 3;
/** A list this short needs no scrolling, so no "recently used" either. */
const RECENT_NEEDS = 8;

/** The model in use, then those picked before. */
function recentOf(value: string | null, picked: readonly string[]): string[] {
  const refs = value === null ? picked : [value, ...picked];
  return [...new Set(refs)].slice(0, RECENT_MAX);
}

/** Remembers a pick, and the model it replaces: that may be the default one,
 *  which nobody picked. */
function rememberPick(ref: string, before: string | null): void {
  updatePrefs((p) => ({
    ...p,
    models: {
      ...p.models,
      recent: recentOf(ref, recentOf(before, p.models.recent)),
    },
  }));
}

/** ⌘⇧D takes the next effort. */
function useVariantShortcut(
  model: ModelInfo | undefined,
  variant: string,
  onPick: (variant: string) => void,
) {
  const latest = useRef({ model, variant, onPick });
  useLayoutEffect(() => {
    latest.current = { model, variant, onPick };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || !e.shiftKey || e.key.toLowerCase() !== "d") return;
      const { model, variant, onPick } = latest.current;
      if (model === undefined || model.variants.length === 0) return;
      const ids = [DEFAULT_VARIANT, ...model.variants.map((v) => v.id)];
      e.preventDefault();
      onPick(ids[(ids.indexOf(variant) + 1) % ids.length] as string);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/**
 * The model a message goes to, and how hard it thinks: a searchable menu of
 * the models the user's providers offer, each with its efforts beside it. An
 * effort picks its model too.
 */
export function ModelPicker({
  value,
  variant,
  onChange,
}: {
  /** A `providerID/modelID` ref; null while nobody knows. */
  value: string | null;
  variant: string;
  onChange: (ref: string, variant: string) => void;
}) {
  const { t } = useLingui();
  const models = useModels();
  const visibility = useSelector(prefs, (p) => p.models);
  const isOpen = useSelector(modelMenuOpen);
  const used = recentOf(value, visibility.recent);
  // As it was when the menu opened: a pick must not move the rows while it
  // closes.
  const [recent, setRecent] = useState(used);
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const current = findModel(models, value);
  const currentVariant = current?.variants.some((v) => v.id === variant)
    ? variant
    : DEFAULT_VARIANT;
  useVariantShortcut(current, currentVariant, (next) => {
    if (value !== null) onChange(value, next);
  });

  const groups = useMemo(() => {
    if (models === null) return [];
    const latest = newestOfFamilies(models.models);
    const byProvider = new Map<string, ModelInfo[]>();
    for (const m of models.models) {
      // The current model always shows, hidden or not.
      if (refOf(m) !== value && !isVisible(m, latest, visibility)) continue;
      byProvider.set(m.providerID, [
        ...(byProvider.get(m.providerID) ?? []),
        m,
      ]);
    }
    const nameOf = (id: string) => models.providers.get(id) ?? id;
    return [...byProvider]
      .sort(
        ([a], [b]) =>
          providerRank(a) - providerRank(b) ||
          nameOf(a).localeCompare(nameOf(b)),
      )
      .map(([id, all]) => ({
        id,
        name: nameOf(id),
        models: all.sort((a, b) =>
          displayName(a).localeCompare(displayName(b)),
        ),
      }));
  }, [models, value, visibility]);
  const shown = groups.flatMap((g) => g.models);

  if (models === null || (value !== null && models.models.length === 0))
    return (
      <InputGroupButton size="sm" variant="outline" disabled>
        <Trans>Reading models…</Trans>
      </InputGroupButton>
    );

  const row = (m: ModelInfo) => (
    <ModelRow
      key={refOf(m)}
      model={m}
      variant={refOf(m) === value ? currentVariant : null}
      onPick={(next) => {
        rememberPick(refOf(m), value);
        onChange(refOf(m), next);
      }}
    />
  );
  const name = current ? displayName(current) : t`Choose model`;
  const effort = variantLabel(currentVariant);
  // Not while searching: the same model would show twice.
  const showRecent = query.trim() === "" && shown.length > RECENT_NEEDS;

  return (
    <Menu.FilterProvider
      autoHighlight
      value={query}
      onValueChange={(next) => {
        setQuery(next);
        list.current?.scrollTo(0, 0);
      }}
    >
      <DropdownMenu
        open={isOpen}
        onOpenChange={(open) => {
          modelMenuOpen.set(open);
          if (open) setRecent(used);
        }}
      >
        <DropdownMenuTrigger
          aria-label={t`Model: ${name}, effort: ${effort}`}
          render={
            <InputGroupButton
              size="sm"
              variant="outline"
              className="min-w-0 shrink gap-1"
            />
          }
        >
          <span className="truncate">{name}</span>
          {current && current.variants.length > 0 && (
            <span className="text-muted-foreground">· {effort}</span>
          )}
        </DropdownMenuTrigger>
        <SearchMenuContent
          label={t`Search models`}
          align="start"
          className="w-64"
        >
          <Menu.Empty className="flex h-72 min-h-0 items-center justify-center text-sm text-muted-foreground empty:hidden">
            <Trans>No models found</Trans>
          </Menu.Empty>
          {/* Of one height: the menu opens upwards, so with fewer results
              the search field would move. */}
          <Menu.List
            ref={list}
            className="h-72 min-h-0 scroll-py-1 overflow-y-auto overscroll-contain p-1 outline-none not-has-[>:not([hidden])]:h-0 not-has-[>:not([hidden])]:p-0"
          >
            {showRecent && (
              <DropdownMenuGroup>
                <DropdownMenuLabel>
                  <Trans>Recently used</Trans>
                </DropdownMenuLabel>
                {recent.flatMap((ref) =>
                  shown.filter((m) => refOf(m) === ref).map(row),
                )}
              </DropdownMenuGroup>
            )}
            {groups.map((g) => (
              <DropdownMenuGroup key={g.id}>
                <DropdownMenuLabel>{g.name}</DropdownMenuLabel>
                {g.models.map(row)}
              </DropdownMenuGroup>
            ))}
          </Menu.List>
        </SearchMenuContent>
      </DropdownMenu>
    </Menu.FilterProvider>
  );
}

function ModelRow({
  model,
  variant,
  onPick,
}: {
  model: ModelInfo;
  /** The effort in use; null for another model than the current one. */
  variant: string | null;
  onPick: (variant: string) => void;
}) {
  const { t } = useLingui();
  const name = displayName(model);
  const label = (
    <>
      <span className="flex-1 truncate">{name}</span>
      {variant !== null && <CheckIcon aria-label={t`Current model`} />}
    </>
  );
  if (model.variants.length === 0)
    return (
      <DropdownMenuItem label={name} onClick={() => onPick(DEFAULT_VARIANT)}>
        {label}
      </DropdownMenuItem>
    );
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger label={name}>{label}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-32">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <Trans>Effort</Trans>
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup value={variant} onValueChange={onPick}>
            {[DEFAULT_VARIANT, ...model.variants.map((v) => v.id)].map((id) => (
              <DropdownMenuRadioItem key={id} value={id} closeOnClick>
                {variantLabel(id)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
