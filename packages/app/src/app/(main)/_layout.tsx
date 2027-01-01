import { router, Stack } from "expo-router";
import { useEffect } from "react";
import { useColorScheme } from "react-native";
import { useNotifications } from "@/hooks/use-notifications";
import { useAccount } from "@/lib/account-instance";
import { useAgreedToAi } from "@/lib/ai-consent";
import { useComputerClient } from "@/lib/computer-client-context";

/**
 * The app's routes and what it takes to see them. One of five is open at
 * any time, in this order: signed out → `sign-in`; not yet agreed that
 * messages go to an AI provider → `ai-consent`; on no computer → `computers`; on one that speaks another protocol version →
 * `update-required`; else the app itself.
 *
 * The gates read who is signed in and which computer the app is on, never
 * whether that computer can be reached: being offline shows inside the app.
 *
 * URL paths leave out route groups (parenthesized folders): `/sign-in`,
 * `/settings`, the `/dev/*` probes and the drawer routes.
 */
export default function MainLayout() {
  const signedIn = useAccount((s) => s.user !== null);
  const { computer, protocolError } = useComputerClient();
  const agreed = useAgreedToAi();
  const onComputer = agreed && computer !== null;
  const blocked = protocolError !== null;
  const scheme = useColorScheme() ?? "light";
  // Without it the router goes to any page that is open now, such as `settings`.
  const start = !signedIn
    ? "/sign-in"
    : !agreed
      ? "/ai-consent"
      : !onComputer
        ? "/computers"
        : blocked
          ? "/update-required"
          : "/";
  // Settings may be open, and would stay in front of nothing.
  useEffect(() => {
    if (signedIn) router.dismissTo(start);
  }, [signedIn, start]);
  // Its question waits until this one is answered.
  useNotifications(agreed);
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={!signedIn} redirectTo={start}>
        {/* The bar holds the code step's back button. */}
        <Stack.Screen
          name="sign-in"
          options={{ headerShown: true, headerTransparent: true, title: "" }}
        />
      </Stack.Protected>
      <Stack.Protected guard={signedIn && !agreed} redirectTo={start}>
        <Stack.Screen name="ai-consent" />
      </Stack.Protected>
      <Stack.Protected guard={agreed && !onComputer} redirectTo={start}>
        <Stack.Screen name="computers" />
      </Stack.Protected>
      <Stack.Protected guard={onComputer && blocked} redirectTo={start}>
        {/* Protocol-mismatch gate. A version mismatch is TERMINAL (no
            retry fixes it) and the main UI is a dead shell behind it
            (every RPC would hang), so the whole surface gates rather
            than badges. Unlike being offline, it is stable until the user
            updates, retries successfully, or goes to another computer. */}
        <Stack.Screen name="update-required" />
      </Stack.Protected>
      <Stack.Protected guard={onComputer && !blocked} redirectTo={start}>
        {/* (drawer) is a route group hosting the main app: Drawer with
            custom session-list sidebar, plus the new-session create page
            (index) and session detail. */}
        <Stack.Screen
          name="(drawer)"
          options={{
            contentStyle: {
              backgroundColor: scheme === "dark" ? "#000000" : "#ffffff",
            },
          }}
        />
        {/* cwd picker — pageSheet hosting an inner Stack so each folder
            tap pushes a new in-sheet route with native edge-swipe back.
            Tapping ✓ confirms via `setLastUsedCwd.mutate(path)` +
            `router.dismissTo("/")`, which bubbles POP_TO past the inner
            stack and pops the cwd-picker screen from (main). */}
        <Stack.Screen
          name="cwd-picker"
          options={{ presentation: "formSheet", sheetGrabberVisible: true }}
        />
        {/* Model picker — the composer chip's sheet. Its first page is
            two or three rows, so it opens low; the model list it pushes
            grows it to full height when scrolled or searched (or
            dragged). An inner Stack carries the header and search bar. */}
        <Stack.Screen
          name="model-picker"
          options={{
            presentation: "formSheet",
            sheetGrabberVisible: true,
            sheetAllowedDetents: [0.4, 1],
          }}
        />
        {/* Dev probe pages — keep as standard pushes, no modal. */}
        <Stack.Screen name="dev/iroh" />
      </Stack.Protected>
      <Stack.Protected guard={agreed} redirectTo={start}>
        {/* Settings rendered as iOS pageSheet — same physics as the
            tool-detail BottomSheet but as a routable modal (gets a URL,
            supports deep linking). The route is a group
            (`settings/_layout.tsx`) hosting an inner native Stack so
            list → computer detail pushes inside the sheet (with native
            back arrow), instead of stacking a second sheet on top. It opens without a computer
            too: the account's devices are there. */}
        <Stack.Screen name="settings" options={{ presentation: "pageSheet" }} />
      </Stack.Protected>
    </Stack>
  );
}
