import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CheckIcon, CopyIcon, TerminalIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type Computer, current, useComputer } from "@/lib/computers";
import { handDraft, NEW_CHAT, textDraft } from "@/lib/drafts";
import { settingsOpen } from "@/lib/prefs";
import { projectName, useCurrentProject, useHome } from "@/lib/projects";
import { extensionKeys, invalidateExtensions } from "@/lib/query";
import { Group, messageOf, Note, Row, Section } from "./parts";

// The MCP servers and skills of the project at hand and those of every
// project. They are kept in files. A server can be switched off and on here,
// which is saved in the file that has it; for anything else one asks the
// agent.

const at = (directory: string | null) =>
  directory === null ? {} : { location: { directory } };

type McpServer = Awaited<
  ReturnType<Computer["client"]["raw"]["mcp"]["list"]>
>["data"][number];

interface Lists<T> {
  /** Of the project alone. */
  project: T[];
  everywhere: T[];
}

/** The project's list holds everything; what is in every project is known
 *  from the list without one. */
async function readLists<T>(
  directory: string | null,
  read: (directory: string | null) => Promise<T[]>,
  idOf: (item: T) => string,
): Promise<Lists<T>> {
  const everywhere = await read(null);
  if (directory === null) return { project: [], everywhere };
  const all = await read(directory);
  const known = new Set(everywhere.map(idOf));
  return {
    project: all.filter((item) => !known.has(idOf(item))),
    everywhere: all.filter((item) => known.has(idOf(item))),
  };
}

function useLists<T>(
  key: readonly (string | null)[],
  directory: string | null,
  read: (directory: string | null) => Promise<T[]>,
  idOf: (item: T) => string,
) {
  return useQuery({
    queryKey: [...key, directory],
    queryFn: () => readLists(directory, read, idOf),
  });
}

function CopyCommand({ command }: { command: string }) {
  const { t } = useLingui();
  const [copied, setCopied] = useState(false);
  return (
    <InputGroup>
      <InputGroupAddon>
        <TerminalIcon />
      </InputGroupAddon>
      <InputGroupInput readOnly aria-label={t`Command`} value={command} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          size="icon-xs"
          aria-label={t`Copy command`}
          onClick={() => {
            void navigator.clipboard.writeText(command);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

/** Nothing for a server that is off: its switch says so. */
const BADGES = {
  pending: (
    <Badge variant="outline">
      <Spinner /> <Trans>Connecting</Trans>
    </Badge>
  ),
  connected: (
    <Badge variant="secondary">
      <Trans>Connected</Trans>
    </Badge>
  ),
  disabled: null,
  failed: (
    <Badge variant="destructive">
      <Trans>Failed</Trans>
    </Badge>
  ),
  needs_auth: (
    <Badge variant="outline">
      <Trans>Needs sign-in</Trans>
    </Badge>
  ),
} satisfies Record<McpServer["status"]["status"], ReactNode>;

function McpRow({
  server: { name, title = name, status },
  directory,
}: {
  server: McpServer;
  directory: string | null;
}) {
  const { id, client } = useComputer();
  // Shows the position asked for until the list has it.
  const [asked, setAsked] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = (isOn: boolean) => {
    setAsked(isOn);
    setError(null);
    client
      .switchMcpServer(name, isOn, directory)
      .then(() => invalidateExtensions(id))
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setAsked(null));
  };
  return (
    <Row
      title={
        // The name is what its settings go by.
        title.toLowerCase() === name.toLowerCase() ? (
          title
        ) : (
          <>
            {title} <span className="text-muted-foreground">{name}</span>
          </>
        )
      }
      description={status.status === "failed" ? status.error : undefined}
      footer={
        error !== null ? (
          <ErrorLine message={error} />
        ) : (
          status.status === "needs_auth" && (
            <CopyCommand command={`thinkite mcp auth ${name}`} />
          )
        )
      }
    >
      {BADGES[status.status]}
      <Switch
        aria-label={title}
        checked={asked ?? status.status !== "disabled"}
        disabled={asked !== null}
        onCheckedChange={change}
      />
    </Row>
  );
}

/** Each list that is not empty, under its title. */
function Groups<T>({
  lists,
  error,
  directory,
  children,
}: {
  lists: Lists<T> | undefined;
  error: Error | null;
  directory: string | null;
  children: (items: T[], title: string) => ReactNode;
}) {
  const { t } = useLingui();
  const home = useHome();
  const isCurrent = useComputer() === current;
  if (lists === undefined)
    return (
      <Section>
        <Note>{error ? error.message : t`Loading…`}</Note>
      </Section>
    );
  // Of this window's computer, the page says how to add one.
  if (!isCurrent && lists.everywhere.length === 0)
    return (
      <Section>
        <Note>
          <Trans>None yet</Trans>
        </Note>
      </Section>
    );
  return (
    <>
      {directory !== null &&
        lists.project.length > 0 &&
        children(
          lists.project,
          directory === home
            ? t`Only without a project`
            : t`Only in ${projectName(directory)}`,
        )}
      {lists.everywhere.length > 0 &&
        children(lists.everywhere, t`In all projects`)}
    </>
  );
}

/** Asks the agent of this window's computer, so only its settings have it. */
function AskAgent({ title, example }: { title: string; example: string }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  if (useComputer() !== current) return null;
  return (
    <Section>
      <Row title={title} description={t`Ask the agent, such as “${example}”`}>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            settingsOpen.set(false);
            handDraft(NEW_CHAT, textDraft(example));
            void navigate({ to: "/" });
          }}
        >
          <Trans>Ask</Trans>
        </Button>
      </Row>
    </Section>
  );
}

/** The project at hand is one of this window's computer. */
function useDirectory(): string | null {
  const project = useCurrentProject();
  return useComputer() === current ? project : null;
}

function McpServers() {
  const { id, client } = useComputer();
  const directory = useDirectory();
  const { data, error } = useLists(
    extensionKeys.mcp(id),
    directory,
    (dir) => client.raw.mcp.list(at(dir)).then((r) => r.data),
    (server) => server.name,
  );
  return (
    <Groups lists={data} error={error} directory={directory}>
      {(servers, title) => (
        <Section key={title} title={title}>
          {servers.map((server) => (
            <McpRow key={server.name} server={server} directory={directory} />
          ))}
        </Section>
      )}
    </Groups>
  );
}

function Skills() {
  const { id: computer, client } = useComputer();
  const directory = useDirectory();
  const { data, error } = useLists(
    extensionKeys.skills(computer),
    directory,
    (dir) => client.raw.skill.list(at(dir)).then((r) => r.data),
    (skill) => skill.path,
  );
  return (
    <Groups lists={data} error={error} directory={directory}>
      {(skills, title) => (
        <Group key={title} title={title}>
          <Accordion>
            {skills.map(({ id, name, description, path }) => (
              <AccordionItem key={id} value={id}>
                <AccordionTrigger>{name}</AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  <p>{description}</p>
                  <p className="wrap-anywhere">{path}</p>
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </Group>
      )}
    </Groups>
  );
}

export function Extensions() {
  const { t } = useLingui();
  return (
    <Tabs defaultValue="mcp" className="gap-5">
      <TabsList>
        <TabsTrigger value="mcp">MCP</TabsTrigger>
        <TabsTrigger value="skills">Skills</TabsTrigger>
      </TabsList>
      <TabsContent value="mcp" className="flex flex-col gap-5">
        <McpServers />
        <AskAgent
          title={t`Add an MCP server`}
          example={t`Add the Notion MCP server`}
        />
      </TabsContent>
      <TabsContent value="skills" className="flex flex-col gap-5">
        <Skills />
        <AskAgent
          title={t`Add a skill`}
          example={t`Make a skill that writes our release notes`}
        />
      </TabsContent>
    </Tabs>
  );
}
