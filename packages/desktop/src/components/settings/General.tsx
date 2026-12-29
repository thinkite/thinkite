import { useSelector } from "@tanstack/react-store";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useAppSetting } from "@/lib/app-setting";
import { prefs, updatePrefs } from "@/lib/prefs";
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

/** A switch whose setting the app keeps, at `path` on its own server. */
function AppSwitch({
  title,
  description,
  path,
}: {
  title: string;
  description: string;
  path: string;
}) {
  const [isOn, turn] = useAppSetting(path);
  return (
    <Row title={title} description={description}>
      {isOn !== undefined && (
        <Switch
          aria-label={title}
          checked={isOn}
          onCheckedChange={(on) => turn(on)}
        />
      )}
    </Row>
  );
}

export function General() {
  return (
    <Section>
      <Appearance />
      <AppSwitch
        title="Keep running in the background"
        description="Chats go on after you quit Thinkite, and your other devices can still reach them"
        path="/api/keep-running"
      />
      <AppSwitch
        title="Let the agent use your browser"
        description="It can open pages and act in them, signed in as you"
        path="/api/agent-browser"
      />
    </Section>
  );
}
