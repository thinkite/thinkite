import { useSyncExternalStore } from "react";

// A window narrower than this has no room for the chat list beside the chat.
const query = window.matchMedia("(max-width: 767px)");

function subscribe(onChange: () => void) {
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export const isMobileNow = () => query.matches;

export const useIsMobile = () => useSyncExternalStore(subscribe, isMobileNow);
