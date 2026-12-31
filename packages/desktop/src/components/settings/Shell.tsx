import { useLingui } from "@lingui/react/macro";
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
/** While the computer has not told. */
const UNKNOWN = { configured: "", shells: [] };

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
    shells,
  };
}

/** Which shell a computer's terminal and agent use. */
export function Shell({ isOff }: { isOff: boolean }) {
  const { t } = useLingui();
  const { id, client } = useComputer();
  const { data = UNKNOWN, error } = useQuery({
    queryKey: ["shells", id],
    queryFn: () => loadShells(client),
    enabled: !isOff,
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
  const options = [
    { value: AUTO, label: t`Auto` },
    ...data.shells.map((s) => ({
      value: s.path,
      label: s.acceptable ? s.name : t`${s.name} (terminal only)`,
    })),
  ];
  const shown = isOff ? undefined : (problem ?? error?.message);
  return (
    <Row
      title="Shell"
      isOff={isOff}
      footer={shown && <ErrorLine message={shown} />}
    >
      <Select
        disabled={isOff || data === UNKNOWN}
        items={options}
        value={picked ?? data.configured}
        onValueChange={(next) => next && change(next)}
      >
        <SelectTrigger
          size="sm"
          aria-label="Shell"
          // The row is greyed as a whole.
          className="w-44 disabled:opacity-100"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {options.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Row>
  );
}
