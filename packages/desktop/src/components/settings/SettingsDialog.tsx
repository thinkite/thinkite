import { useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { nameOf } from "@thinkite/client";
import {
  ArrowLeftIcon,
  BlocksIcon,
  BoxIcon,
  InfoIcon,
  Settings2Icon,
  UserRoundIcon,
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
import { type SettingsPage, settingsOpen, settingsPage } from "@/lib/prefs";
import { cn } from "@/lib/utils";
import { About } from "./About";
import { Account } from "./Account";
import { Extensions } from "./Extensions";
import { General } from "./General";
import { Models } from "./Models";
import { integrationsQuery } from "./ProviderDialog";

const PAGES = [
  { value: "general", label: "General", icon: Settings2Icon },
  { value: "models", label: "Models", icon: BoxIcon },
  { value: "extensions", label: "Extensions", icon: BlocksIcon },
  { value: "account", label: "Account", icon: UserRoundIcon },
  { value: "about", label: "About", icon: InfoIcon },
] satisfies { value: SettingsPage; [key: string]: unknown }[];

function Page({
  page,
  sub,
  onSub,
}: {
  page: SettingsPage;
  sub: string | null;
  onSub: (sub: string | null) => void;
}) {
  switch (page) {
    case "general":
      return <General />;
    case "models":
      return <Models sub={sub} onSub={onSub} />;
    case "extensions":
      return <Extensions />;
    case "account":
      return <Account />;
    case "about":
      return <About />;
  }
}

function Pages() {
  const page = useSelector(settingsPage);
  // The provider a click on Models' page led to: the only second level.
  const [sub, setSub] = useState<string | null>(null);
  const { data: integrations } = useQuery(integrationsQuery);
  const provider = integrations?.find((i) => i.id === sub);
  const goTo = (next: SettingsPage) => {
    settingsPage.set(next);
    setSub(null);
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
          {provider && (
            <Button
              // For the keyboard to go on from.
              autoFocus
              variant="ghost"
              size="icon-sm"
              aria-label="Back"
              className="-ml-1.5"
              onClick={() => setSub(null)}
            >
              <ArrowLeftIcon />
            </Button>
          )}
          <DialogTitle
            className={cn(
              "min-w-0 flex-1 truncate",
              !provider && "max-md:sr-only",
            )}
          >
            {provider
              ? nameOf(provider)
              : PAGES.find((p) => p.value === page)?.label}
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
              className={cn("mr-auto w-32 md:hidden", provider && "hidden")}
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
          key={`${page}/${provider?.id}`}
          className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-5"
        >
          <Page page={page} sub={sub} onSub={setSub} />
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
