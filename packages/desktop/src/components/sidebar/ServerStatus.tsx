import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useConnectionStatus } from "@thinkite/client/react";
import { CircleAlertIcon } from "lucide-react";
import { useState } from "react";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { chatStore } from "@/lib/client";
import { isHere } from "@/lib/computers";
import { server } from "@/lib/server";

const DOWN = isHere ? msg`Server not running` : msg`Can't reach this computer`;

/** The server while it can't be reached; nothing once it can. The store
 *  keeps looking for it, so a server that was started shows up by itself. */
export function ServerStatus() {
  const { t } = useLingui();
  const status = useConnectionStatus(chatStore);
  const [starting, setStarting] = useState(false);
  if (status === "ready") return null;
  const down = status === "error" && !starting;
  const restart = () => {
    setStarting(true);
    // Asking where the server is starts it. The store finds it within 2 s.
    server
      .address()
      .then(() => new Promise((resolve) => setTimeout(resolve, 3_000)))
      .catch((err) => console.warn("[server] start failed:", err))
      .finally(() => setStarting(false));
  };
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        disabled={!down || !isHere}
        className="disabled:opacity-100"
        onClick={restart}
      >
        {down ? <CircleAlertIcon className="text-destructive" /> : <Spinner />}
        <span>{down ? t(DOWN) : t`Connecting`}</span>
        {down && isHere && (
          <span className="ml-auto text-muted-foreground">
            <Trans>Restart</Trans>
          </span>
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
