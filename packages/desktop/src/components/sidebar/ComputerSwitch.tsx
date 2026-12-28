import { ChevronsUpDownIcon, LaptopIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { useComputers } from "@/lib/account";
import { current, switchTo } from "@/lib/computers";
import { openSettings } from "@/lib/prefs";

/** Which computer the window works on; nothing while there is only this. */
export function ComputerSwitch() {
  const computers = useComputers();
  if (computers.length === 1) return null;
  const name = computers.find(({ id }) => id === current.id)?.name;
  return (
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<SidebarMenuButton aria-label={`Computer: ${name}`} />}
        >
          <LaptopIcon />
          <span>{name}</span>
          <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-(--anchor-width)">
          <DropdownMenuRadioGroup value={current.id}>
            {computers.map(({ id, name }) => (
              <DropdownMenuRadioItem
                key={id}
                value={id}
                onClick={() => switchTo(id === null ? null : { id, name })}
              >
                <span className="truncate">{name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => openSettings("devices")}>
            Manage devices
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}
