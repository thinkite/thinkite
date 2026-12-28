import { createRoot } from "react-dom/client";
import { AddComputer } from "./AddComputer";
import "../styles.css";

const system = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () =>
  document.documentElement.classList.toggle("dark", system.matches);
system.addEventListener("change", applyTheme);
applyTheme();

createRoot(document.getElementById("root")!).render(
  <AddComputer
    given={new URLSearchParams(location.search).get("code") ?? ""}
    // Browsers do not send what is behind the #.
    digits={/^#(\d{6})$/.exec(location.hash)?.[1] ?? null}
  />,
);
