import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { prefs } from "./lib/prefs";
import { queryClient } from "./lib/query";
import { routeTree } from "./routeTree.gen";
import "./styles.css";

const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

/** The theme in the color mode chosen in settings. */
function App() {
  const mode = useSelector(prefs, (p) => p.appearance.mode);
  return (
    <Theme theme={neutralTheme} mode={mode}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </Theme>
  );
}

// In development this file can run twice in one page: when the app's server
// is rebuilt the window loads again, and a stylesheet update that arrives
// during that load runs the entry a second time (seen as React's "createRoot
// on a container that has already been passed to createRoot" error). A
// second root would leave the first app running in a detached copy of the
// page: two of everything, and the hidden copy's browser panel takes the
// frames from the visible one. So the root is kept on its element and only
// rendered again.
const container = document.getElementById("root") as HTMLElement & {
  appRoot?: Root;
};
container.appRoot ??= createRoot(container);
const root = container.appRoot;
root.render(
  <StrictMode>
    <App />
  </StrictMode>,
);
