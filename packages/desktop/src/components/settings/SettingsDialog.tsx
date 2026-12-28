import { useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { nameOf } from "@thinkite/client";
import {
  ChevronLeftIcon,
  InfoIcon,
  LaptopIcon,
  Settings2Icon,
} from "lucide-react";
import { useState } from "react";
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
import { cn } from "@/lib/utils";
import { About } from "./About";
import { Devices, HERE } from "./Devices";
import { Extensions } from "./Extensions";
import { General } from "./General";
import { Models } from "./Models";

const PAGES = [
  { value: "general", label: "General", icon: Settings2Icon },
  { value: "devices", label: "Devices", icon: LaptopIcon },
  { value: "about", label: "About", icon: InfoIcon },
] satisfies { value: SettingsPage; [key: string]: unknown }[];

const PARTS = { models: "Models", extensions: "Extensions" };

function Page({ page, inside }: { page: SettingsPage; inside: Inside }) {
  // The way back from a computer's settings leads to where they were opened.
  const [opened, setOpened] = useState([HERE]);
  if (page === "general") return <General />;
  if (page === "about") return <About />;
  if (inside === null) return <Devices opened={opened} onOpen={setOpened} />;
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

/** The title, and where the way back leads. */
function useTitle(page: SettingsPage, inside: Inside) {
  const computers = useComputers();
  const { data: integrations } = useQuery({
    ...integrationsQuery(computerOf(inside?.computer ?? null)),
    enabled: inside?.provider !== undefined,
  });
  if (inside === null)
    return { title: PAGES.find((p) => p.value === page)?.label };
  const { computer, part } = inside;
  const provider = integrations?.find((i) => i.id === inside.provider);
  if (provider)
    return {
      title: nameOf(provider),
      from: { title: PARTS[part], inside: { computer, part } },
    };
  const name = computers.find(({ id }) => id === computer)?.name ?? "Devices";
  return { title: PARTS[part], from: { title: name, inside: null } };
}

function Pages() {
  const page = useSelector(settingsPage);
  const inside = useSelector(deviceSettings);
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
            <SidebarGroupLabel>Settings</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {PAGES.map(({ value, label, icon: Icon }) => (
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
            items={PAGES}
            value={page}
            onValueChange={(next) => next && goTo(next)}
          >
            <SelectTrigger
              aria-label="Settings page"
              size="sm"
              className={cn("mr-auto w-32 md:hidden", from && "hidden")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {PAGES.map(({ value, label }) => (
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
