import {
  Button,
  Form,
  Host,
  HStack,
  Image,
  Section,
  Spacer,
  Text,
} from "@expo/ui/swift-ui";
import {
  disabled,
  font,
  foregroundStyle,
  lineLimit,
} from "@expo/ui/swift-ui/modifiers";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { connectedOf } from "@thinkite/client";
import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { type ReactNode, useEffect, useState } from "react";
import { useIntegrations } from "@/hooks/use-integrations";
import { useOfflineComputers } from "@/hooks/use-offline-computers";
import { useServerModels } from "@/hooks/use-server-models";
import { account, useAccount } from "@/lib/account-instance";
import type { TransportDiagnostics } from "@/lib/computer-client";
import {
  statusColor,
  statusLabel,
  useComputerClient,
} from "@/lib/computer-client-context";
import { confirmRemoval } from "@/lib/confirm-removal";
import { nameOf } from "@/lib/provider-names";

const GRAY = "#8E8E93";

/**
 * One computer of the account, iOS-only. See settings/index.ios.tsx for why
 * this lives in the SwiftUI namespace instead of the universal API.
 *
 * The one the app is on shows its model providers and its connection; any
 * other can be switched to.
 * Destructive action uses `<Button role="destructive" label="...">` —
 * SwiftUI gives us systemRed (auto light/dark adapt), red-tinted cell
 * highlight on press, and a "destructive" VoiceOver hint, all native.
 */
export default function SettingsComputerScreen() {
  const { t } = useLingui();
  const { key } = useLocalSearchParams<{ key: string }>();
  const computer = useAccount((s) =>
    s.computers?.find((c) => c.publicKey === key),
  );
  const { computer: current, connectionStatus, client } = useComputerClient();
  const isCurrent = current?.publicKey === key;
  const offline =
    useOfflineComputers(computer === undefined || isCurrent ? [] : [computer])
      .length > 0;

  // Measurement panel: poll live wire diagnostics while this screen is
  // up. 1s is fast enough to watch a QUIC path migrate during a
  // roaming test, cheap enough to not matter (samples are synchronous
  // FFI reads).
  const [diag, setDiag] = useState<TransportDiagnostics | null>(null);
  useEffect(() => {
    const sample = () => setDiag(client.transportDiagnostics());
    sample();
    const id = setInterval(sample, 1000);
    return () => clearInterval(id);
  }, [client]);

  const onUse = () => {
    // Off the settings sheet and off any session first: it is the other
    // computer's.
    router.dismissTo("/");
    void account.select(key);
  };

  const onRemove = () =>
    confirmRemoval({ id: key, name: computer?.name ?? null }, () => {
      if (!isCurrent) router.back();
    });

  return (
    <>
      <Stack.Screen options={{ title: computer?.name ?? t`Computer` }} />
      <Host style={{ flex: 1 }}>
        <Form>
          {isCurrent ? null : (
            <Section>
              <Button
                label={t`Use this computer`}
                onPress={onUse}
                modifiers={[disabled(offline)]}
              />
              {offline ? (
                <InfoRow label={t`Status`}>
                  <Text
                    modifiers={[foregroundStyle("#8E8E93")]}
                  >{t`Offline`}</Text>
                </InfoRow>
              ) : null}
            </Section>
          )}
          {isCurrent && <Models />}
          {isCurrent ? (
            <Section>
              <InfoRow label={t`Status`}>
                <Image
                  systemName="circle.fill"
                  size={10}
                  color={statusColor(connectionStatus)}
                />
                <Text modifiers={[foregroundStyle("#8E8E93")]}>
                  {t(statusLabel(connectionStatus))}
                </Text>
              </InfoRow>
              <InfoRow label={t`Protocol`}>
                <Text
                  modifiers={[
                    font({ design: "monospaced" }),
                    foregroundStyle("#8E8E93"),
                  ]}
                >
                  {PROTOCOL_VERSION}
                </Text>
              </InfoRow>
            </Section>
          ) : null}
          {/* Live wire panel. Rows degrade to "—" while offline. */}
          {isCurrent ? (
            <Section title={t`Connection`}>
              <InfoRow label={t`Transport`}>
                <Text modifiers={[foregroundStyle("#8E8E93")]}>
                  {diag === null ? "—" : diag.kind}
                </Text>
              </InfoRow>
              <InfoRow label={t`Connected in`}>
                <Text
                  modifiers={[
                    font({ design: "monospaced" }),
                    foregroundStyle("#8E8E93"),
                  ]}
                >
                  {diag === null
                    ? "—"
                    : t`${diag.wireMs + diag.helloMs} ms (wire ${diag.wireMs} + hello ${diag.helloMs})`}
                </Text>
              </InfoRow>
              {diag?.rttMs !== undefined && (
                <InfoRow label={t`RTT`}>
                  <Text
                    modifiers={[
                      font({ design: "monospaced" }),
                      foregroundStyle("#8E8E93"),
                    ]}
                  >
                    {diag.rttMs} ms
                  </Text>
                </InfoRow>
              )}
              {diag?.paths?.map((p) => (
                <InfoRow
                  key={p.id}
                  label={t`Path ${p.id}` + (p.isSelected ? " ●" : "")}
                >
                  <Text
                    modifiers={[
                      font({ design: "monospaced", size: 12 }),
                      foregroundStyle("#8E8E93"),
                    ]}
                  >
                    {`${p.kind} ${shortAddr(p.remoteAddr)} ${p.rttMs}ms`}
                  </Text>
                </InfoRow>
              ))}
            </Section>
          ) : null}
          <Section>
            {/* `role` is SwiftUI's ButtonRole
                ('default' | 'cancel' | 'destructive'), not an HTML/ARIA
                role attribute. Drives systemRed + VoiceOver "destructive"
                hint at the SwiftUI layer. */}
            <Button
              role="destructive"
              label={t`Remove from account`}
              onPress={onRemove}
            />
          </Section>
        </Form>
      </Host>
    </>
  );
}

/** The model providers of the computer that the app is on. */
function Models() {
  const { t } = useLingui();
  const { connectionStatus } = useComputerClient();
  const { data } = useIntegrations();
  const models = useServerModels();
  if (data === undefined || connectionStatus !== "online")
    return (
      <Section title={t`Models`}>
        <Text modifiers={[foregroundStyle(GRAY)]}>
          {t`Shown while your computer is online`}
        </Text>
      </Section>
    );
  const countOf = (id: string) => {
    const count = models.filter((m) => m.providerID === id).length;
    return t`${plural(count, { one: "# model", other: "# models" })}`;
  };
  return (
    <Section title={t`Models`}>
      {connectedOf(data).map((provider) => (
        <Button
          key={provider.id}
          onPress={() =>
            router.push({
              pathname: "/settings/provider",
              params: { id: provider.id },
            })
          }
        >
          <HStack alignment="center" spacing={8}>
            <Text modifiers={[foregroundStyle("primary"), lineLimit(1)]}>
              {nameOf(provider)}
            </Text>
            <Spacer />
            <Text modifiers={[foregroundStyle(GRAY)]}>
              {countOf(provider.id)}
            </Text>
            <Image systemName="chevron.right" size={14} color={GRAY} />
          </HStack>
        </Button>
      ))}
      <Button
        label={t`Add provider`}
        onPress={() => router.push("/settings/connect")}
      />
    </Section>
  );
}

/** Compress a path address for one Form row: relay URLs lose scheme +
 *  trailing dot-slash noise, IPs pass through. */
function shortAddr(addr: string): string {
  return addr.replace(/^https?:\/\//, "").replace(/\.?\/?$/, "");
}

/**
 * Compact label-left / value-right Form row (iOS Settings value-cell). Label is
 * primary; pass the value as children (tint it secondary at the call site).
 */
function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <HStack alignment="center" spacing={8}>
      <Text modifiers={[foregroundStyle("primary")]}>{label}</Text>
      <Spacer />
      {children}
    </HStack>
  );
}
