import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

// Opens the chat's folder in another app: the icon in the one last picked
// from the list of installed apps (server/open-in.ts), Finder until one is.
// A pick is kept whether or not the app opened, and an app no longer
// installed falls back to Finder.

/** Must match server/open-in's OpenInApp. */
interface OpenInApp {
  id: string;
  name: string;
}

const FINDER: OpenInApp = { id: "finder", name: "Finder" };
const KEY = "thinkite:open-in";

function readChoice(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function saveChoice(id: string): void {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // Private mode: the choice still holds for this run.
  }
}

function AppIcon({ app }: { app: OpenInApp }) {
  return (
    <img
      src={`/api/open-in/icon?app=${encodeURIComponent(app.id)}`}
      alt=""
      className="size-4 shrink-0"
      draggable={false}
    />
  );
}

function open(app: OpenInApp, directory: string): void {
  void fetch(
    `/api/open-in?app=${encodeURIComponent(app.id)}&directory=${encodeURIComponent(directory)}`,
    { method: "POST" },
  )
    .then(async (res) => {
      if (!res.ok) throw new Error(await res.text());
    })
    .catch((err) => console.warn(`[open-in] ${app.name} failed:`, err));
}

export function OpenIn({ directory }: { directory: string }) {
  const { t } = useLingui();
  const { data: apps = [FINDER] } = useQuery({
    queryKey: ["open-in"],
    queryFn: async () => {
      const res = await fetch("/api/open-in");
      if (!res.ok) throw new Error(await res.text());
      return (await res.json()) as OpenInApp[];
    },
  });
  const [choice, setChoice] = useState(readChoice);
  const current = apps.find((a) => a.id === choice) ?? FINDER;

  const pick = (id: string) => {
    const app = apps.find((a) => a.id === id) ?? FINDER;
    saveChoice(app.id);
    setChoice(app.id);
    open(app, directory);
  };

  return (
    <ButtonGroup>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t`Open in ${current.name}`}
              onClick={() => open(current, directory)}
            />
          }
        >
          <AppIcon app={current} />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <Trans>Open in {current.name}</Trans>
        </TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="outline"
              size="icon-sm"
              className="w-6"
              aria-label={t`Open in another app`}
            />
          }
        >
          <ChevronDownIcon className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuRadioGroup value={current.id} onValueChange={pick}>
            {apps.map((app) => (
              <DropdownMenuRadioItem key={app.id} value={app.id} closeOnClick>
                <AppIcon app={app} /> {app.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}
