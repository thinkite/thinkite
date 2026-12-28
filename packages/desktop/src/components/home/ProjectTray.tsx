import { Menu } from "@base-ui/react/menu";
import { useQuery } from "@tanstack/react-query";
import {
  CopyIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  MessageCircleIcon,
} from "lucide-react";
import { useState } from "react";
import { ComposerTray } from "@/components/chat/ComposerTray";
import { SearchMenuContent } from "@/components/SearchMenu";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { client } from "@/lib/client";
import { chooseFolder, NO_PROJECT, projectName } from "@/lib/projects";
import { vcsKeys } from "@/lib/query";

// The tray is grey: hovering must be a shade darker to show.
const onTray =
  "hover:bg-foreground/5 aria-expanded:bg-foreground/5 dark:hover:bg-foreground/10 dark:aria-expanded:bg-foreground/10";

function ProjectPicker({
  value,
  home,
  recent,
  onChange,
  onError,
}: {
  value: string | null;
  home: string | null;
  recent: readonly string[];
  onChange: (directory: string) => void;
  onError: (message: string) => void;
}) {
  const [query, setQuery] = useState("");
  const { contains } = Menu.useFilter();
  const search = query.trim();
  const found = recent.filter(
    (d) => search === "" || contains(projectName(d), search),
  );
  const names = recent.map(projectName);
  /** Where a project is, if another has its name. */
  const hintOf = (directory: string) =>
    names.filter((n) => n === projectName(directory)).length > 1
      ? directory.split("/").at(-2)
      : undefined;

  return (
    // Filtered here (`filter={null}`): the entry below the list always stays.
    <Menu.FilterProvider
      filter={null}
      autoHighlight={found.length > 0}
      value={query}
      onValueChange={setQuery}
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          title={value ?? undefined}
          render={<Button variant="ghost" size="sm" className={onTray} />}
        >
          {value !== null && value === home ? (
            <MessageCircleIcon />
          ) : (
            <FolderIcon />
          )}
          <span className="max-w-60 truncate">
            {value === null
              ? "Choose project"
              : value === home
                ? NO_PROJECT
                : projectName(value)}
          </span>
        </DropdownMenuTrigger>
        <SearchMenuContent label="Search projects" className="w-64">
          <Menu.List className="flex min-h-0 flex-col outline-none">
            {/* As high as all of them need, also while searching: the
                search field would move. */}
            <div
              className="min-h-0 scroll-py-1 overflow-y-auto overscroll-contain p-1"
              style={{
                height: `min(18rem, ${Math.max(recent.length, 1) * 2 + 0.5}rem)`,
              }}
            >
              <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
                {found.map((directory) => (
                  <DropdownMenuRadioItem
                    key={directory}
                    value={directory}
                    title={directory}
                    closeOnClick
                  >
                    <span className="truncate">{projectName(directory)}</span>
                    <span className="truncate text-muted-foreground">
                      {hintOf(directory)}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {found.length === 0 && (
                <p
                  role="presentation"
                  className="flex h-full items-center justify-center text-sm text-muted-foreground"
                >
                  {recent.length === 0
                    ? "No projects yet"
                    : "No projects found"}
                </p>
              )}
            </div>
            <div className="shrink-0 border-t p-1">
              {home !== null && (
                <DropdownMenuItem onClick={() => onChange(home)}>
                  <MessageCircleIcon /> {NO_PROJECT}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() =>
                  void chooseFolder().then(
                    (directory) => {
                      if (directory !== null) onChange(directory);
                    },
                    (err: unknown) => onError(String(err)),
                  )
                }
              >
                <FolderOpenIcon /> Choose folder…
              </DropdownMenuItem>
            </div>
          </Menu.List>
        </SearchMenuContent>
      </DropdownMenu>
    </Menu.FilterProvider>
  );
}

/** The branch the project is on; nothing outside a repository. */
function BranchButton({ directory }: { directory: string }) {
  const { data } = useQuery({
    queryKey: vcsKeys.info(directory),
    queryFn: () => client.vcs(directory),
  });
  // `git rev-parse --abbrev-ref` says `heads/x` when a tag is named x too.
  const branch = data?.branch.current?.replace(/^heads\//, "");
  if (branch === undefined) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Current branch: ${branch}`}
        title={branch}
        render={
          <Button
            variant="ghost"
            size="sm"
            className={`min-w-0 shrink text-muted-foreground ${onTray}`}
          />
        }
      >
        <GitBranchIcon />
        <span className="max-w-48 truncate">{branch}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" className="w-auto">
        <DropdownMenuItem
          onClick={() => void navigator.clipboard.writeText(branch)}
        >
          <CopyIcon /> Copy branch name
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** On the edge of a new chat's composer: its project, and the branch. */
export function ProjectTray({
  directory,
  home,
  recent,
  onPick,
  onError,
}: {
  directory: string | null;
  home: string | null;
  recent: readonly string[];
  onPick: (directory: string) => void;
  onError: (message: string) => void;
}) {
  return (
    <ComposerTray>
      <ProjectPicker
        value={directory}
        home={home}
        recent={recent}
        onChange={onPick}
        onError={onError}
      />
      {directory !== null && (
        <BranchButton key={directory} directory={directory} />
      )}
    </ComposerTray>
  );
}
