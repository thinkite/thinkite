import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { CodeForm } from "@/components/code-form";
import { account, messageOf, useAccount } from "@/lib/account-instance";
import { queryClient } from "@/lib/query-client";

const CHECK_MS = 5_000;

/**
 * `/let-in`: a device wants to join the account, and the user enters the
 * code that it shows. Opens by itself (see hooks/use-asking.ts), and from the
 * device's row in Settings. Closes by itself when the device does not wait
 * any more: the user has entered the code on another device, or gave up.
 */
export default function LetInRoute() {
  const link = useLocalSearchParams<{ key: string; name: string }>();
  // The user may tap the notification of another device meanwhile.
  return <LetIn key={link.key} device={link.key} linkName={link.name} />;
}

function LetIn({ device, linkName }: { device: string; linkName: string }) {
  const asking = useAccount((s) =>
    s.waiting.find((one) => one.publicKey === device),
  );
  const isAsking = asking !== undefined;
  // Anybody can make a link, so its name counts only if there is no other.
  const name = asking?.name ?? linkName;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [isDone, setDone] = useState(false);
  // A link to this page may be older than what the app knows.
  const [isChecked, setChecked] = useState(isAsking);
  const [hasAsked, setHasAsked] = useState(isAsking);
  if (isAsking && !hasAsked) setHasAsked(true);
  useEffect(() => {
    const check = () =>
      account
        .checkWaiting()
        .catch(() => undefined)
        .finally(() => setChecked(true));
    void check();
    // Another device may be faster.
    const timer = setInterval(() => void check(), CHECK_MS);
    return () => clearInterval(timer);
  }, []);

  // It does not ask while its answer to our code is on the way.
  const isOver = isDone || (isChecked && !isAsking && !busy && !failed);
  const isLate = isOver && !hasAsked;
  useEffect(() => {
    if (isOver && !isLate) close();
  }, [isOver, isLate]);

  const letIn = async (code: string) => {
    setBusy(true);
    setFailed(false);
    try {
      await account.letIn(device, code);
      void queryClient.invalidateQueries({ queryKey: ["account", "devices"] });
      setDone(true);
    } catch (err) {
      setFailed(true);
      throw err;
    } finally {
      setBusy(false);
    }
  };
  const refuse = () =>
    Alert.alert(
      "Sign out this device?",
      `${name} won't get your API keys. If you don't know it, somebody may have access to your email, so change that password.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Sign out",
          style: "destructive",
          onPress: () => {
            setFailed(false);
            account
              .removeDevice({ id: device, publicKey: device })
              .catch((err: unknown) =>
                Alert.alert("Not signed out", messageOf(err)),
              );
          },
        },
      ],
    );

  return (
    <>
      <Stack.Screen
        options={{
          title: isLate ? "Not waiting any more" : "Add a new device?",
        }}
      />
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          icon="xmark"
          accessibilityLabel="Close"
          onPress={close}
        />
      </Stack.Toolbar>
      <View className="flex-1 px-6 pt-20">
        <Text className="text-base text-gray-500 dark:text-gray-400">
          {isLate ? (
            `${name} was added already, or it stopped waiting.`
          ) : (
            <>
              Enter the code shown on{" "}
              <Text className="font-semibold text-black dark:text-white">
                {name}
              </Text>
              . It can then use your API keys and control your computers.
            </>
          )}
        </Text>
        {isLate ? null : (
          <>
            <View className="mt-5">
              <CodeForm
                label={`Code shown on ${name}`}
                submitLabel="Add device"
                onSubmit={letIn}
              />
            </View>
            <Pressable
              accessibilityRole="button"
              className="mt-5 self-center"
              hitSlop={8}
              disabled={busy}
              onPress={refuse}
            >
              <Text className="text-base text-gray-900 dark:text-gray-200">
                This isn't my device
              </Text>
            </Pressable>
          </>
        )}
      </View>
    </>
  );
}

/** Once: the device may stop asking just as the user closes the page. */
function close() {
  if (router.canGoBack()) router.back();
  // It was opened by a link.
  else router.replace("/");
}
