import { useMutation, useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { prefs, updatePrefs } from "@/lib/prefs";
import { queryClient } from "@/lib/query";
import { Row, Section } from "./parts";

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
      description="Chats go on after you quit Thinkite, and your other devices can still reach them"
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
      <KeepRunning />
    </Section>
  );
}
