import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  ChevronLeftIcon,
  InfoIcon,
  LaptopIcon,
  Settings2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { useComputers } from "@/lib/account";
import { ComputerContext, computerOf } from "@/lib/computers";
import { integrationsQuery } from "@/lib/models";
import {
  type DeviceSettings,
  deviceSettings,
  type SettingsPage,
  settingsOpen,
  settingsPage,
} from "@/lib/prefs";
import { nameOf } from "@/lib/provider-names";
import { cn } from "@/lib/utils";
import { About } from "./About";
import { Devices } from "./Devices";
import { Extensions } from "./Extensions";
import { General } from "./General";
import { Models } from "./Models";

const PAGES = [
  { value: "general", label: msg`General`, icon: Settings2Icon },
  { value: "devices", label: msg`Devices`, icon: LaptopIcon },
  { value: "about", label: msg`About`, icon: InfoIcon },
] satisfies { value: SettingsPage; [key: string]: unknown }[];

const PARTS = { models: msg`Models`, extensions: msg`Extensions` };

function Page({ page, inside }: { page: SettingsPage; inside: Inside }) {
  if (page === "general") return <General />;
  if (page === "about") return <About />;
  if (inside === null) return <Devices />;
  return (
    <ComputerContext value={computerOf(inside.computer)}>
      {inside.part === "extensions" ? (
        <Extensions />
      ) : (
        <Models
          sub={inside.provider ?? null}
          onSub={(provider) =>
            deviceSettings.set({
              computer: inside.computer,
              part: "models",
              ...(provider !== null && { provider }),
            })
          }
        />
      )}
    </ComputerContext>
  );
}

type Inside = DeviceSettings | null;

function usePages() {
  const { t } = useLingui();
  return PAGES.map((page) => ({ ...page, label: t(page.label) }));
}

/** The title, and where the way back leads. */
function useTitle(page: SettingsPage, inside: Inside) {
  const { t } = useLingui();
  const pages = usePages();
  const computers = useComputers();
  const { data: integrations } = useQuery({
    ...integrationsQuery(computerOf(inside?.computer ?? null)),
    enabled: inside?.provider !== undefined,
  });
  if (inside === null)
    return { title: pages.find((p) => p.value === page)?.label };
  const { computer, part } = inside;
  const provider = integrations?.find((i) => i.id === inside.provider);
  if (provider)
    return {
      title: nameOf(provider),
      from: { title: t(PARTS[part]), inside: { computer, part } },
    };
  const name = computers.find(({ id }) => id === computer)?.name ?? t`Devices`;
  return { title: t(PARTS[part]), from: { title: name, inside: null } };
}

function Pages() {
  const { t } = useLingui();
  const page = useSelector(settingsPage);
  const inside = useSelector(deviceSettings);
  const pages = usePages();
  const { title, from } = useTitle(page, inside);
  const goTo = (next: SettingsPage) => {
    settingsPage.set(next);
    deviceSettings.set(null);
  };
  return (
    <>
      <Sidebar collapsible="none" className="w-48 border-r max-md:hidden">
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>
              <Trans>Settings</Trans>
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {pages.map(({ value, label, icon: Icon }) => (
                  <SidebarMenuItem key={value}>
                    <SidebarMenuButton
                      isActive={value === page}
                      onClick={() => goTo(value)}
                    >
                      <Icon />
                      <span>{label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
      </Sidebar>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center gap-2 pr-14 pl-5">
          {from && (
            <Button
              // For the keyboard to go on from.
              autoFocus
              variant="ghost"
              size="sm"
              className="-ml-2 text-muted-foreground"
              onClick={() => deviceSettings.set(from.inside)}
            >
              <ChevronLeftIcon data-icon="inline-start" />
              {from.title}
            </Button>
          )}
          <DialogTitle
            className={cn("min-w-0 flex-1 truncate", !from && "max-md:sr-only")}
          >
            {title}
          </DialogTitle>
          {/* In a narrow window, in place of the list on the left. */}
          <Select
            items={pages}
            value={page}
            onValueChange={(next) => next && goTo(next)}
          >
            <SelectTrigger
              aria-label={t`Settings page`}
              size="sm"
              className={cn("mr-auto w-32 md:hidden", from && "hidden")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {pages.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </header>
        <div
          // Each page from its top.
          key={`${page}/${title}`}
          className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-5"
        >
          <Page page={page} inside={inside} />
        </div>
      </div>
    </>
  );
}

export function SettingsDialog() {
  const open = useSelector(settingsOpen);
  return (
    <Dialog open={open} onOpenChange={(next) => settingsOpen.set(next)}>
      <DialogContent
        id="settings"
        className="flex h-[min(620px,calc(100svh-2rem))] gap-0 overflow-hidden p-0 sm:max-w-220"
      >
        <Pages />
      </DialogContent>
    </Dialog>
  );
}
