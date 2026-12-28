import { useQuery } from "@tanstack/react-query";
import type { Client } from "@thinkite/client";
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
import { useComputer } from "@/lib/computers";
import { messageOf, Row } from "./parts";

const AUTO = "auto";

async function loadShells(client: Client) {
  const [shells, config] = await Promise.all([
    client.raw.config.shells(),
    client.raw.config.get(),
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

/** Which shell a computer's terminal and agent use. */
export function Shell() {
  const { id, client } = useComputer();
  const { data, error } = useQuery({
    queryKey: ["shells", id],
    queryFn: () => loadShells(client),
  });
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const change = (next: string) => {
    const before = picked;
    setPicked(next);
    setProblem(null);
    client.raw.config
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
