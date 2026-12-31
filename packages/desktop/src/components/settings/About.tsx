import { msg, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { ThinkiteMark } from "@/components/ThinkiteMark";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { computerOf } from "@/lib/computers";
import { serviceInfoKey } from "@/lib/query";
import {
  checkForUpdate,
  installUpdate,
  readyVersion,
  type UpdateInfo,
  useUpdate,
} from "@/lib/update";
import { Row, Section } from "./parts";

const REPO = "https://github.com/thinkite/thinkite";
const LINKS = [
  { title: msg`Release notes`, href: `${REPO}/releases` },
  { title: msg`Report a problem`, href: `${REPO}/issues` },
];

/** One line on where the app's update stands. */
function updateNote(update: UpdateInfo): string {
  const { state } = update;
  const ready = readyVersion(state);
  if (ready !== undefined)
    return update.notApplied === ready
      ? t`${ready} didn't install last time; restart to try again`
      : t`${ready} is ready to install`;
  if (!update.packaged && state.status === "idle")
    return t`Updates work in the installed app only`;
  switch (state.status) {
    case "checking":
      return t`Checking for updates…`;
    case "downloading":
      return t`Downloading ${state.version}… ${state.percent}%`;
    case "installing":
      return t`Restarting into ${state.version}…`;
    case "up-to-date":
      return t`Up to date`;
    case "error":
      return state.message;
    default:
      return t`Checked every hour; updates download on their own`;
  }
}

function Updates({ update }: { update: UpdateInfo }) {
  const { t } = useLingui();
  const isReady = readyVersion(update.state) !== undefined;
  const isBusy = ["checking", "downloading", "installing"].includes(
    update.state.status,
  );
  return (
    <Row title={t`Updates`} description={updateNote(update)}>
      <Button
        size="sm"
        variant={isReady ? "default" : "outline"}
        disabled={isBusy || (!isReady && !update.packaged)}
        onClick={() => void (isReady ? installUpdate() : checkForUpdate())}
      >
        {isBusy && <Spinner />}
        {isReady ? t`Restart to update` : t`Check now`}
      </Button>
    </Row>
  );
}

export function About() {
  const { t } = useLingui();
  const { data: server } = useQuery({
    queryKey: serviceInfoKey,
    queryFn: () => computerOf(null).client.info(),
  });
  const update = useUpdate();
  return (
    <>
      <Item size="sm">
        <ItemMedia>
          <ThinkiteMark className="size-10" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>Thinkite {update?.version}</ItemTitle>
          <ItemDescription>
            {server ? t`Server ${server.version}` : t`Server not connected`}
          </ItemDescription>
        </ItemContent>
      </Item>
      {update && (
        <Section>
          <Updates update={update} />
        </Section>
      )}
      <Section>
        {LINKS.map(({ title, href }) => (
          <Row key={href} title={t(title)} href={href} />
        ))}
      </Section>
    </>
  );
}
