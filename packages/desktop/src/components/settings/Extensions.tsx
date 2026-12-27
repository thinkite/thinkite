import { Badge } from "@astryxdesign/core/Badge";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { useState } from "react";
import { ocClient } from "../../lib/oc";
import { extensionKeys } from "../../lib/query";
import { Note, Row, Section, useLoad } from "./parts";

// Settings › Extensions: the server's MCP servers and skills, one tab each,
// read-only. It has no plugins.

function McpServers() {
  const mcp = useLoad(extensionKeys.mcp, () =>
    ocClient.raw.mcp.list().then((r) => r.data),
  );
  return (
    <Section title="MCP servers">
      {mcp.error ? (
        <Note text={mcp.error} />
      ) : mcp.data === null ? (
        <Note text="Loading…" />
      ) : mcp.data.length === 0 ? (
        <Note text="No MCP servers" />
      ) : (
        mcp.data.map((s) => (
          <Row key={s.name} title={s.name}>
            <Badge label={s.status.status} />
          </Row>
        ))
      )}
    </Section>
  );
}

function Skills() {
  const skills = useLoad(extensionKeys.skills, () =>
    ocClient.raw.skill.list().then((r) => r.data),
  );
  return (
    <Section title="Skills">
      {skills.error ? (
        <Note text={skills.error} />
      ) : skills.data === null ? (
        <Note text="Loading…" />
      ) : skills.data.length === 0 ? (
        <Note text="No skills" />
      ) : (
        skills.data.map((s) => (
          <Row key={s.id} title={s.name} description={s.description} />
        ))
      )}
    </Section>
  );
}

const TABS = [
  { value: "mcp", label: "MCP", Panel: McpServers },
  { value: "skills", label: "Skills", Panel: Skills },
] as const;

export function Extensions() {
  const [tab, setTab] = useState<string>("mcp");
  const current = TABS.find((t) => t.value === tab) ?? TABS[0];
  return (
    <>
      <div className="mb-4">
        <TabList
          aria-label="Extensions"
          role="tablist"
          size="sm"
          hasDivider
          value={current.value}
          onChange={setTab}
        >
          {TABS.map((t) => (
            <Tab
              key={t.value}
              value={t.value}
              label={t.label}
              panelId={`extensions-${t.value}`}
            />
          ))}
        </TabList>
      </div>
      <div id={`extensions-${current.value}`} role="tabpanel">
        <current.Panel />
      </div>
    </>
  );
}
