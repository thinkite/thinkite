import { i18n } from "@lingui/core";
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { I18nProvider } from "@lingui/react";
import { createRoot } from "react-dom/client";
import { AddComputer } from "./AddComputer";
import { readAddress } from "./api";
import "../styles.css";

const system = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () =>
  document.documentElement.classList.toggle("dark", system.matches);
system.addEventListener("change", applyTheme);
applyTheme();

// For the desktop app's components.
i18n.setMessagesCompiler(compileMessage);
i18n.loadAndActivate({ locale: "en", messages: {} });

createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <AddComputer {...readAddress()} />
  </I18nProvider>,
);
