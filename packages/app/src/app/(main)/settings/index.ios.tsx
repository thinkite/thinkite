import {
  Button,
  Form,
  Host,
  HStack,
  Image,
  Menu,
  Section,
  Spacer,
  Text,
  VStack,
} from "@expo/ui/swift-ui";
import {
  font,
  foregroundStyle,
  frame,
  lineLimit,
  padding,
  resizable,
  truncationMode,
} from "@expo/ui/swift-ui/modifiers";
import { useQueryClient } from "@tanstack/react-query";
import { Asset } from "expo-asset";
import Constants from "expo-constants";
import { router, Stack } from "expo-router";
import { useDevices } from "@/hooks/use-devices";
import { useOfflineComputers } from "@/hooks/use-offline-computers";
import { useServerModels, useServerProviders } from "@/hooks/use-server-models";
import {
  useSetThemePreference,
  useThemePreference,
} from "@/hooks/use-theme-preference";
import type { AccountDevice } from "@/lib/account";
import { useAccount } from "@/lib/account-instance";
import { statusColor, useComputerClient } from "@/lib/computer-client-context";
import { computerIcon } from "@/lib/computer-icon";
import { clearLastUsedCwd } from "@/lib/last-used-cwd";
import type { ThemePref } from "@/lib/theme-preference";

/**
 * Settings root, iOS-only. Uses `@expo/ui/swift-ui` (Form, Section, Button +
 * custom label) directly instead of the universal API.
 *
 * Why not universal: universal Button on iOS always pushes a `buttonStyle()`
 * modifier (even for `variant="text"` → `buttonStyle("plain")`), which
 * overrides the Form-aware automatic style SwiftUI would otherwise pick.
 * Tested empirically: gives a chunky filled capsule for the destructive
 * action when we want a borderless Settings-style row. Going to swift-ui
 * namespace lets us hand the Button to Form raw and let the iOS list-style
 * inheritance kick in.
 *
 * Disclosure rows use `<Button>` with custom HStack label so SwiftUI's
 * Form/List provides cell highlight on tap for free, and full-row hit
 * area without needing `contentShape`. Inside Form, the auto-borderless
 * Button preserves children foreground colors (title primary, subtitle
 * gray, chevron gray).
 *
 * `index.tsx` is an Android stub that returns null — V0 is iOS-only.
 * The stub exists solely so expo-router's typed-routes generator picks
 * up `/settings` (it scans bare-extension files only, no platform suffix).
 */
export default function SettingsIndexScreen() {
  const { computer: current, connectionStatus } = useComputerClient();
  const computers = useAccount((s) => s.computers) ?? [];
  const offline = useOfflineComputers(
    computers.filter((c) => c.publicKey !== current?.publicKey),
  );
  const waiting = useAccount((s) => s.waiting);
  const { data: devices = [] } = useDevices();
  const email = useAccount((s) => s.user?.email ?? "");
  const queryClient = useQueryClient();
  const version = Constants.expoConfig?.version ?? "—";

  // Those above have a row already. An older Thinkite does not say which
  // computer it is on, only its name.
  const others = devices.filter(
    (device) =>
      !waiting.some((one) => one.publicKey === device.publicKey) &&
      !computers.some((one) =>
        device.publicKey === null
          ? device.platform === "macOS" && one.name === device.name
          : one.publicKey === device.publicKey,
      ),
  );

  // Wipe the persisted "last used cwd" so the next New-session lands on the
  // empty placeholder again — lets you toggle that state without a Metro
  // reload. Invalidate so live subscribers re-read null immediately.
  const onClearLastCwd = async () => {
    await clearLastUsedCwd();
    queryClient.invalidateQueries({ queryKey: ["lastUsedCwd"] });
  };

  return (
    <>
      <Stack.Screen options={{ title: "Settings" }} />
      {/* Top-left Cancel — iOS HIG: dismiss/back actions on the leading
          edge, as in cwd-picker. */}
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          icon="xmark"
          accessibilityLabel="Close"
          onPress={() => router.back()}
        />
      </Stack.Toolbar>
      <Host style={{ flex: 1 }}>
        <Form>
          <Section title="General">
            <AppearanceMenu />
          </Section>
          <Models />
          <Section title="Devices">
            {waiting.map(({ publicKey, name }) => (
              <Button
                key={publicKey}
                onPress={() =>
                  router.push({
                    pathname: "/let-in",
                    params: { key: publicKey, name },
                  })
                }
              >
                <HStack alignment="center" spacing={8}>
                  <VStack alignment="leading">
                    <Text
                      modifiers={[foregroundStyle("primary"), lineLimit(1)]}
                    >
                      {name}
                    </Text>
                    <Text
                      modifiers={[font({ size: 13 }), foregroundStyle(GRAY)]}
                    >
                      Wants to join your account
                    </Text>
                  </VStack>
                  <Spacer />
                  <Text>Enter code</Text>
                </HStack>
              </Button>
            ))}
            {computers.map((computer) => (
              <Button
                key={computer.publicKey}
                onPress={() =>
                  router.push({
                    pathname: "/settings/computer",
                    params: { key: computer.publicKey },
                  })
                }
              >
                <HStack alignment="center" spacing={8}>
                  <Image
                    uiImage={Asset.fromModule(computerIcon(computer)).uri}
                    modifiers={[resizable(), frame({ width: 26, height: 26 })]}
                  />
                  {/* Without an explicit foreground style, SwiftUI Button
                      tints the title text with the current accent color
                      (system blue). `foregroundStyle("primary")` forces
                      the literal `Color.primary` (black/white auto-adapt). */}
                  <Text modifiers={[foregroundStyle("primary"), lineLimit(1)]}>
                    {computer.name}
                  </Text>
                  <Spacer />
                  {/* The one the app is on shows its connection. Another
                      only says when it cannot be reached; its page still
                      opens, to remove it. */}
                  {computer.publicKey === current?.publicKey ? (
                    <Image
                      systemName="circle.fill"
                      size={10}
                      color={statusColor(connectionStatus)}
                    />
                  ) : offline.includes(computer.publicKey) ? (
                    <Text modifiers={[foregroundStyle("#8E8E93")]}>
                      Offline
                    </Text>
                  ) : null}
                  <Image systemName="chevron.right" size={14} color="#8E8E93" />
                </HStack>
              </Button>
            ))}
            {others.map((device) => (
              <DeviceRow key={device.id} device={device} />
            ))}
          </Section>
          <Section
            title="Account"
            footer={
              <Text
                modifiers={[
                  font({ size: 13 }),
                  foregroundStyle("#8E8E93"),
                  padding({ top: 16 }),
                  frame({ maxWidth: Infinity }),
                ]}
              >
                Version {version}
              </Text>
            }
          >
            <Button onPress={() => router.push("/settings/account")}>
              <HStack alignment="center" spacing={8}>
                <Text
                  modifiers={[
                    foregroundStyle("primary"),
                    lineLimit(1),
                    truncationMode("middle"),
                  ]}
                >
                  {email}
                </Text>
                <Spacer />
                <Image systemName="chevron.right" size={14} color="#8E8E93" />
              </HStack>
            </Button>
          </Section>
          {/* Dev-only probe pages, relocated here from the session-list
              sidebar so the sidebar stays product-clean. Whole section is
              stripped from release builds via __DEV__ (a literal the bundler
              dead-code-eliminates). Pushes resolve at the (main) Stack level
              and present a card over this settings sheet; back returns here. */}
          {__DEV__ && (
            <Section title="Developer">
              <DisclosureRow
                label="iroh probe"
                onPress={() => router.push("/dev/iroh")}
              />
              <Button
                label="Clear last cwd (test placeholder)"
                onPress={onClearLastCwd}
              />
            </Section>
          )}
        </Form>
      </Host>
    </>
  );
}

const GRAY = "#8E8E93";

/** The model providers of the computer that the app is on. They are changed
 *  there: this phone has no API keys. */
function Models() {
  const { connectionStatus } = useComputerClient();
  const names = useServerProviders();
  const models = useServerModels();
  const providers = [...names]
    .map(([id, name]) => ({
      id,
      name,
      count: models.filter((m) => m.providerID === id).length,
    }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Section title="Models">
      {providers.length === 0 && (
        <Text modifiers={[foregroundStyle(GRAY)]}>
          {connectionStatus === "online"
            ? "No providers on this computer yet"
            : "Shown while your computer is online"}
        </Text>
      )}
      {providers.map(({ id, name, count }) => (
        <Button
          key={id}
          onPress={() =>
            router.push({ pathname: "/settings/provider", params: { id } })
          }
        >
          <HStack alignment="center" spacing={8}>
            <Text modifiers={[foregroundStyle("primary"), lineLimit(1)]}>
              {name}
            </Text>
            <Spacer />
            <Text modifiers={[foregroundStyle(GRAY)]}>
              {count === 1 ? "1 model" : `${count} models`}
            </Text>
            <Image systemName="chevron.right" size={14} color={GRAY} />
          </HStack>
        </Button>
      ))}
    </Section>
  );
}

/** A phone, or a computer that cannot be used from here now. */
function DeviceRow({ device }: { device: AccountDevice }) {
  const { id, name, platform, current } = device;
  const row = (
    <HStack alignment="center" spacing={8}>
      <Image
        systemName={
          platform === "iOS" || platform === "Android"
            ? "iphone"
            : "desktopcomputer"
        }
        size={18}
        color={GRAY}
        modifiers={[frame({ width: 26, height: 26 })]}
      />
      <Text modifiers={[foregroundStyle("primary"), lineLimit(1)]}>
        {name ?? "Unknown device"}
      </Text>
      <Spacer />
      {current ? (
        <Text modifiers={[foregroundStyle(GRAY)]}>This phone</Text>
      ) : (
        <Image systemName="chevron.right" size={14} color={GRAY} />
      )}
    </HStack>
  );
  // This phone signs out under Account.
  if (current) return row;
  return (
    <Button
      onPress={() =>
        router.push({ pathname: "/settings/device", params: { id } })
      }
    >
      {row}
    </Button>
  );
}

/**
 * A borderless Form row with a leading title and trailing chevron — the
 * disclosure-cell shape iOS Settings uses for "tap to drill in". Same
 * Button-with-HStack-label trick as the computer rows (auto-borderless inside
 * Form, preserves child foreground colors, full-row hit area + tap
 * highlight). `foregroundStyle("primary")` keeps the title black/white
 * instead of inheriting the accent tint a bare Button title would get.
 */
function DisclosureRow({
  label,
  onPress,
}: {
  label: string;
  onPress: () => void;
}) {
  return (
    <Button onPress={onPress}>
      <HStack alignment="center" spacing={8}>
        <Text modifiers={[foregroundStyle("primary")]}>{label}</Text>
        <Spacer />
        <Image systemName="chevron.right" size={14} color="#8E8E93" />
      </HStack>
    </Button>
  );
}

const APPEARANCE_OPTIONS: { value: ThemePref; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

/**
 * Appearance row: a static "Appearance" label on the left; on the right, a
 * `Menu` whose trigger is ONLY the current value + up/down glyph (just that
 * trailing chunk is tappable, not the whole row). The menu lists the three
 * options with a leading checkmark on the selected one (iOS's native
 * menu-selection affordance). Picking applies + persists via
 * `useSetThemePreference` (one `Uniwind.setTheme` flips the whole app).
 */
function AppearanceMenu() {
  const { data: pref = "system" } = useThemePreference();
  const setPref = useSetThemePreference();
  const current = APPEARANCE_OPTIONS.find((o) => o.value === pref);

  return (
    <HStack alignment="center" spacing={8}>
      <Text modifiers={[foregroundStyle("primary")]}>Appearance</Text>
      <Spacer />
      <Menu
        label={
          <HStack alignment="center" spacing={4}>
            {/* iOS 26 SwiftUI Menu clips a dynamic-width label for ~1 frame
                on mount (expo/expo#44579 — an OS Menu bug, not Expo). Reserve
                width for the longest option ("System") and trailing-align so
                the value sits flush against the chevron and never clips.
                ~60pt covers it at body size. */}
            <Text
              modifiers={[
                foregroundStyle("#8E8E93"),
                frame({ minWidth: 60, alignment: "trailing" }),
              ]}
            >
              {current?.label ?? "System"}
            </Text>
            <Image
              systemName="chevron.up.chevron.down"
              size={12}
              color="#8E8E93"
            />
          </HStack>
        }
      >
        {APPEARANCE_OPTIONS.map((o) => (
          <Button
            key={o.value}
            label={o.label}
            systemImage={o.value === pref ? "checkmark" : undefined}
            onPress={() => setPref(o.value)}
          />
        ))}
      </Menu>
    </HStack>
  );
}
