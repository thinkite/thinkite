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

apply();
system.addEventListener("change", apply);
prefs.subscribe(apply);
