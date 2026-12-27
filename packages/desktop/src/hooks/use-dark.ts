import { useSyncExternalStore } from "react";

const root = document.documentElement;

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(root, { attributeFilter: ["class"] });
  return () => observer.disconnect();
}

/** Whether the app shows in dark, as chosen or as the system does. */
export const useDark = () =>
  useSyncExternalStore(subscribe, () => root.classList.contains("dark"));
