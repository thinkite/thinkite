import { useMutation, useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ocClient } from "@/lib/oc";
import { prefs, updatePrefs } from "@/lib/prefs";
import { queryClient } from "@/lib/query";
import { messageOf, Row, Section } from "./parts";

type Mode = ReturnType<typeof prefs.get>["appearance"]["mode"];

function Appearance() {
  const mode = useSelector(prefs, (p) => p.appearance.mode);
  return (
    <Row title="Appearance">
      <ToggleGroup
        aria-label="Appearance"
        variant="outline"
        size="sm"
        spacing={0}
        value={[mode]}
        // Pressing the one in use says "none": nothing changes.
        onValueChange={([next]) => {
          if (next)
            updatePrefs((p) => ({ ...p, appearance: { mode: next as Mode } }));
        }}
      >
        <ToggleGroupItem value="system">System</ToggleGroupItem>
        <ToggleGroupItem value="light">Light</ToggleGroupItem>
        <ToggleGroupItem value="dark">Dark</ToggleGroupItem>
      </ToggleGroup>
    </Row>
  );
}

const AUTO = "auto";

async function loadShells() {
  const [shells, config] = await Promise.all([
    ocClient.raw.config.shells(),
    ocClient.raw.config.get(),
  ]);
  let configured = AUTO;
  for (const entry of config)
    if (entry.type === "document" && entry.info.shell)
      configured = entry.info.shell;
  return {
    configured,
    options: [
      { value: AUTO, label: "Auto" },
      ...shells.map((s) => ({
        value: s.path,
        label: s.acceptable ? s.name : `${s.name} (terminal only)`,
      })),
    ],
  };
}

function Shell() {
  const { data, error } = useQuery({
    queryKey: ["shells"],
    queryFn: loadShells,
  });
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const change = (next: string) => {
    const before = picked;
    setPicked(next);
    setProblem(null);
    ocClient.raw.config
      .update({ shell: next === AUTO ? null : next })
      .catch((err: unknown) => {
        setPicked(before);
        setProblem(messageOf(err));
      });
  };
  const shown = problem ?? error?.message;
  return (
    <Row
      title="Shell"
      description="Used by the terminal and the agent"
      footer={shown && <ErrorLine message={shown} />}
    >
      {data && (
        <Select
          items={data.options}
          value={picked ?? data.configured}
          onValueChange={(next) => next && change(next)}
        >
          <SelectTrigger aria-label="Shell" className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {data.options.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      )}
    </Row>
  );
}

const readKeepRunning = (path: string, init?: RequestInit) =>
  fetch(path, init).then((res) => res.json() as Promise<boolean>);

/** The app's own process acts on it when it quits (server/quit.ts). */
function KeepRunning() {
  const queryKey = ["keep-running"];
  const { data } = useQuery({
    queryKey,
    queryFn: () => readKeepRunning("/api/keep-running"),
  });
  const { mutate, variables } = useMutation({
    mutationFn: (on: boolean) =>
      readKeepRunning(`/api/keep-running?on=${on}`, { method: "POST" }),
    onSuccess: (on) => queryClient.setQueryData(queryKey, on),
  });
  const isOn = variables ?? data;
  return (
    <Row
      title="Keep running in the background"
      description="Chats go on after you quit Thinkite, and your phone can still reach them"
    >
      {isOn !== undefined && (
        <Switch
          aria-label="Keep running in the background"
          checked={isOn}
          onCheckedChange={(on) => mutate(on)}
        />
      )}
    </Row>
  );
}

export function General() {
  return (
    <Section>
      <Appearance />
      <Shell />
      <KeepRunning />
    </Section>
  );
}
