import { isDesktopShell } from "./desktop-shell";
import { prefs } from "./prefs";

// The color mode chosen in settings, or the system's. shadcn's dark colors
// hang on the root element's `dark` class.

const system = window.matchMedia("(prefers-color-scheme: dark)");

function apply(): void {
  const { mode } = prefs.get().appearance;
  const dark = mode === "system" ? system.matches : mode === "dark";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
}

/** The window's own parts follow the mode too (server/index.ts). */
let told: string | undefined;
function tellWindow(): void {
  const { mode } = prefs.get().appearance;
  if (!isDesktopShell || mode === told) return;
  told = mode;
  void fetch(`/api/appearance?mode=${mode}`, { method: "POST" }).catch(
    () => {},
  );
}

apply();
tellWindow();
system.addEventListener("change", apply);
prefs.subscribe(() => {
  apply();
  tellWindow();
});
