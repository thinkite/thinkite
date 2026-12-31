import { Trans, useLingui } from "@lingui/react/macro";
import { useSelector } from "@tanstack/react-store";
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
import { useAppSetting } from "@/lib/app-setting";
import { prefs, updatePrefs } from "@/lib/prefs";
import type { Language, Locale } from "../../../locales";
import { Row, Section } from "./parts";

type Mode = ReturnType<typeof prefs.get>["appearance"]["mode"];

function Appearance() {
  const { t } = useLingui();
  const mode = useSelector(prefs, (p) => p.appearance.mode);
  return (
    <Row title={t`Appearance`}>
      <ToggleGroup
        aria-label={t`Appearance`}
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
        <ToggleGroupItem value="system">
          <Trans>System</Trans>
        </ToggleGroupItem>
        <ToggleGroupItem value="light">
          <Trans>Light</Trans>
        </ToggleGroupItem>
        <ToggleGroupItem value="dark">
          <Trans>Dark</Trans>
        </ToggleGroupItem>
      </ToggleGroup>
    </Row>
  );
}

/** Each under its own name, for whoever can't read the one in use. */
const LANGUAGES = [
  { value: "en", label: "English" },
  { value: "zh", label: "中文" },
] satisfies { value: Locale; label: string }[];

function LanguageRow() {
  const { t } = useLingui();
  const language = useSelector(prefs, (p) => p.language);
  const options: { value: Language; label: string }[] = [
    { value: "system", label: t`System` },
    ...LANGUAGES,
  ];
  return (
    <Row title={t`Language`}>
      <Select
        items={options}
        value={language}
        onValueChange={(next) =>
          next && updatePrefs((p) => ({ ...p, language: next }))
        }
      >
        <SelectTrigger size="sm" aria-label={t`Language`} className="w-44">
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
  const { t } = useLingui();
  return (
    <Section>
      <Appearance />
      <LanguageRow />
      <AppSwitch
        title={t`Keep running in the background`}
        description={t`Chats go on after you quit Thinkite, and your other devices can still reach them`}
        path="/api/keep-running"
      />
      <AppSwitch
        title={t`Let the agent use your browser`}
        description={t`It can open pages and act in them, signed in as you`}
        path="/api/agent-browser"
      />
    </Section>
  );
}
