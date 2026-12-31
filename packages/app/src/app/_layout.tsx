// Must be first: installs the global crypto polyfills (getRandomValues +
// randomUUID) before any consumer — ed25519 identity, client ids — runs.
import "@/lib/polyfills";
// Sets the language before anything is drawn.
import "@/lib/language";
import "@/global.css";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { useLingui } from "@lingui/react/macro";
import { BottomSheetProvider } from "@swmansion/react-native-bottom-sheet";
import { QueryClientProvider } from "@tanstack/react-query";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import {
  SafeAreaListener,
  SafeAreaProvider,
} from "react-native-safe-area-context";
import { Uniwind } from "uniwind";
import { useAccountSync } from "@/lib/account-instance";
import { RuntimeGate } from "@/lib/client";
import {
  ComputerClientProvider,
  useComputerClient,
} from "@/lib/computer-client-context";
import { ComputerScope } from "@/lib/computer-scope";
import { PortForwarder } from "@/lib/port-forward";
import { queryClient } from "@/lib/query-client";
import { SafeAreaView } from "@/lib/styled";
import { getThemePreference } from "@/lib/theme-preference";

// Hold the native splash open through the computer handshake. Per Expo docs,
// preventAutoHideAsync MUST run in module scope (not inside a hook) — by the
// time a useEffect fires, the splash has already auto-hidden.
SplashScreen.preventAutoHideAsync().catch(() => undefined);
SplashScreen.setOptions({ duration: 200, fade: true });

export default function RootLayout() {
  const scheme = useColorScheme() ?? "light";
  useAccountSync();

  // Apply the persisted theme preference once on boot. `Uniwind.setTheme` drives
  // the className variants + Appearance.setColorScheme (→ every useColorScheme
  // consumer and the nav ThemeProvider below). Default "system" is uniwind's own
  // default, so a fresh install is a no-op. Brief flash possible: SecureStore is
  // async, so we sit at system for a frame or two before a forced theme lands.
  useEffect(() => {
    void getThemePreference().then((pref) => Uniwind.setTheme(pref));
  }, []);

  return (
    <I18nProvider i18n={i18n}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <KeyboardProvider>
            <QueryClientProvider client={queryClient}>
              <ComputerClientProvider>
                {/* Headless: starts/tears down the server-over-iroh
                  runtime (the chat store and its event stream) off the
                  computer connection status. */}
                <RuntimeGate />
                {/* Headless: the Mac's dev servers on the phone's
                  localhost while the app is in the foreground. */}
                <PortForwarder />
                <ComputerScope />
                <SafeAreaListener
                  onChange={({ insets }) => {
                    Uniwind.updateInsets(insets);
                  }}
                >
                  <ThemeProvider
                    value={scheme === "dark" ? DarkTheme : DefaultTheme}
                  >
                    <ComputerGate>
                      {/* BottomSheetProvider hosts the portal that the tool-call
                        `ModalBottomSheet` renders into. It MUST sit ABOVE the
                        navigator (Stack) so the portal — and its scrim —
                        paint over the native UINavigationBar header: an in-tree
                        RN sheet nested inside a screen renders BELOW that native
                        bar (react-native-screens#525, gorhom#502). It MUST also
                        stay INSIDE SafeAreaProvider — the sheet calls
                        useSafeAreaFrame()/useSafeAreaInsets(), which throw with
                        no provider above them. Inside every app provider, just
                        above the Stack, satisfies both; matches SWM's own
                        example (SafeAreaProvider > BottomSheetProvider > nav). */}
                      <BottomSheetProvider>
                        <Stack screenOptions={{ headerShown: false }}>
                          <Stack.Screen name="(main)" />
                        </Stack>
                      </BottomSheetProvider>
                    </ComputerGate>
                  </ThemeProvider>
                </SafeAreaListener>
              </ComputerClientProvider>
            </QueryClientProvider>
          </KeyboardProvider>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </I18nProvider>
  );
}

// Boot gate. Three concerns are intentionally separate:
//
//   - `isInitialized` — sticky flag, "have we reached any settled state
//     this launch?" Once true we render the real app shell, which may
//     itself be in an `offline` connection state — that's fine, the
//     session list shows an offline badge and the retry loop heals it.
//   - `isLoading` / `error` — the live status. Drives the first-attempt
//     error UI and the Retry button's pending state.
//   - `graceElapsed` — a short post-mount timer. Within the grace the
//     native splash covers the pre-init window so the sub-second happy
//     path never flashes a connecting screen. Past the grace, if we're
//     still pre-init, we hand the splash off to a rendered Connecting
//     view so a computer-down boot shows live feedback instead of sitting
//     on a frozen splash / blank screen for the whole CONNECT_TIMEOUT_MS.
//
// Which screen to show is NOT decided here: see `(main)/_layout`.
function ComputerGate({ children }: { children: React.ReactNode }) {
  const { isInitialized, isLoading, error, reset } = useComputerClient();
  const [graceElapsed, setGraceElapsed] = useState(false);

  // Short grace so the happy path (sub-second connect) stays behind the
  // native splash and never flashes the Connecting view.
  useEffect(() => {
    const t = setTimeout(() => setGraceElapsed(true), 700);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    // Hide the native splash once we reach a settled state, hit an error,
    // OR the grace elapses — whichever is first. Past the grace we own the
    // screen with a rendered view, so the splash must hand off rather than
    // sit on top of it.
    if (isInitialized || error || graceElapsed) {
      SplashScreen.hideAsync().catch(() => undefined);
    }
  }, [isInitialized, error, graceElapsed]);

  if (!isInitialized) {
    if (error) {
      return (
        <ConnectError
          message={error.message}
          onRetry={reset}
          retrying={isLoading}
        />
      );
    }
    // Pre-init: stay behind the native splash during the grace, then
    // reveal the Connecting view if the handshake is still in flight.
    return graceElapsed ? <Connecting /> : null;
  }

  return <View className="flex-1">{children}</View>;
}

// Pre-init connecting screen, shown once the splash-grace elapses and the
// initial handshake is still in flight — most visibly when the Mac is
// asleep / Thinkite is not running there, where the handshake runs the full
// CONNECT_TIMEOUT_MS before the boot path falls to `offline`. The computer
// hint appears after a few seconds so a slightly-slow-but-fine connect
// doesn't flash it.
function Connecting() {
  const { t } = useLingui();
  const [showHint, setShowHint] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShowHint(true), 3000);
    return () => clearTimeout(t);
  }, []);
  return (
    <SafeAreaView className="flex-1 items-center justify-center bg-white px-6 dark:bg-black">
      <ActivityIndicator />
      <Text className="mt-4 text-base font-medium text-gray-900 dark:text-gray-100">
        {t`Connecting to your computer…`}
      </Text>
      {showHint ? (
        <Text className="mt-2 text-center text-xs text-gray-500 dark:text-gray-400">
          {t`Make sure Thinkite is open on it.`}
        </Text>
      ) : null}
    </SafeAreaView>
  );
}

function ConnectError({
  message,
  onRetry,
  retrying,
}: {
  message: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  const { t } = useLingui();
  return (
    <SafeAreaView className="flex-1 items-center justify-center bg-white px-6 dark:bg-black">
      <Text className="text-base font-medium text-red-600 dark:text-red-400">
        {t`Couldn't connect`}
      </Text>
      <Text className="mt-2 text-center text-xs text-gray-500 dark:text-gray-400">
        {message}
      </Text>
      <Pressable
        onPress={onRetry}
        disabled={retrying}
        className="mt-5 rounded-md bg-gray-900 px-4 py-2 dark:bg-gray-100"
        style={retrying ? { opacity: 0.5 } : undefined}
      >
        <Text className="text-sm font-medium text-white dark:text-black">
          {retrying ? t`Retrying…` : t`Retry`}
        </Text>
      </Pressable>
    </SafeAreaView>
  );
}
