import { router } from "expo-router";
import { SymbolView } from "expo-symbols";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Image,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { useOfflineComputers } from "@/hooks/use-offline-computers";
import { account, messageOf, useAccount } from "@/lib/account-instance";
import { computerIcon, offlineComputerIcon } from "@/lib/computer-icon";

/** The Mac side is done by hand, and shows up here within a few seconds. */
const POLL_MS = 4000;

/**
 * `/computers`: signed in, but on no computer. Either the account has none
 * yet, and this says how to add the first (the app goes to it as soon as it
 * appears), or there are several to choose from. Choosing one flips the
 * route gate in `(main)/_layout.tsx`.
 */
export default function ComputersRoute() {
  const email = useAccount((s) => s.user?.email ?? "");
  const computers = useAccount((s) => s.computers);
  const offline = useOfflineComputers(computers ?? []);
  const notice = useAccount((s) => s.notice);
  const waiting = useAccount((s) => s.waiting);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (AppState.currentState !== "background") {
        try {
          await account.resume();
          if (alive) setError(null);
        } catch (err) {
          if (alive) setError(messageOf(err));
        }
      }
      if (alive) timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  const empty = computers !== null && computers.length === 0;

  return (
    <View className="flex-1 bg-white dark:bg-black">
      <ScrollView
        contentContainerClassName="grow px-6 pb-6 pt-safe-offset-16"
        alwaysBounceVertical={false}
      >
        <Text className="text-3xl font-bold text-black dark:text-white">
          {empty ? "Add your Mac" : "Choose a computer"}
        </Text>
        {notice?.type === "computer_gone" ? (
          <Text className="mt-2 text-base text-gray-500 dark:text-gray-400">
            {`Remote control is off for ${notice.name}. Switch it on there to use it again.`}
          </Text>
        ) : empty ? (
          <Text className="mt-2 text-base text-gray-500 dark:text-gray-400">
            Do this once on the Mac you want to use from here.
          </Text>
        ) : null}

        {/* It asks by itself once. This is for whoever closed that. */}
        {waiting.map(({ publicKey, name }) => (
          <Pressable
            key={publicKey}
            accessibilityRole="button"
            className="mt-6 flex-row items-center gap-3 rounded-2xl bg-gray-100 px-4 py-3 active:bg-gray-200 dark:bg-neutral-900 dark:active:bg-neutral-800"
            onPress={() =>
              router.push({
                pathname: "/let-in",
                params: { key: publicKey, name },
              })
            }
          >
            <View className="flex-1">
              <Text
                className="text-lg text-black dark:text-white"
                numberOfLines={1}
              >
                {name}
              </Text>
              <Text className="text-sm text-gray-500 dark:text-gray-400">
                Wants to join your account
              </Text>
            </View>
            <Text className="text-base text-blue-500">Enter code</Text>
          </Pressable>
        ))}

        {computers === null ? (
          error === null ? (
            <ActivityIndicator className="mt-12" />
          ) : null
        ) : empty ? (
          <View className="mt-8 gap-6">
            <Step n={1} title="Open Thinkite on your Mac">
              Get it at thinkite.dev/mac.
            </Step>
            <Step n={2} title="Sign in with the same email">
              {email}
            </Step>
            <Text className="text-base text-gray-500 dark:text-gray-400">
              Your Mac then opens here by itself. If not, switch on “Remote
              control” there, in Settings, under Account.
            </Text>
          </View>
        ) : (
          <View className="mt-8 overflow-hidden rounded-2xl bg-gray-100 dark:bg-neutral-900">
            {computers.map((computer, i) => {
              const isOffline = offline.includes(computer.publicKey);
              return (
                <Pressable
                  key={computer.publicKey}
                  accessibilityRole="button"
                  className={`flex-row items-center gap-3 px-4 py-4 active:bg-gray-200 dark:active:bg-neutral-800 ${
                    i === 0
                      ? ""
                      : "border-t border-gray-200 dark:border-neutral-800"
                  }`}
                  disabled={isOffline}
                  onPress={() => void account.select(computer.publicKey)}
                >
                  <Image
                    source={
                      isOffline
                        ? offlineComputerIcon(computer)
                        : computerIcon(computer)
                    }
                    className="size-7"
                  />
                  <Text
                    className={`flex-1 text-lg ${
                      isOffline
                        ? "text-gray-400 dark:text-gray-500"
                        : "text-black dark:text-white"
                    }`}
                    numberOfLines={1}
                  >
                    {computer.name}
                  </Text>
                  {isOffline ? (
                    <Text className="text-base text-gray-400 dark:text-gray-500">
                      Offline
                    </Text>
                  ) : (
                    <SymbolView
                      name="chevron.right"
                      size={14}
                      tintColor="#8E8E93"
                    />
                  )}
                </Pressable>
              );
            })}
          </View>
        )}

        {error === null ? null : (
          <Text className="mt-6 text-sm text-red-500">{error}</Text>
        )}
      </ScrollView>

      <View className="items-center px-6 pb-safe-offset-4">
        <Text
          className="text-sm text-gray-500 dark:text-gray-400"
          numberOfLines={1}
        >
          {`Signed in as ${email}`}
        </Text>
        <Pressable
          className="mt-2"
          hitSlop={8}
          onPress={() => void account.signOut()}
        >
          <Text className="text-sm text-gray-900 underline dark:text-gray-200">
            Sign out
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function Step({
  n,
  title,
  children,
}: {
  n: number;
  title: string;
  children: string;
}) {
  return (
    <View className="flex-row gap-4">
      <View className="h-8 w-8 items-center justify-center rounded-full bg-blue-500/15">
        <Text className="text-base font-semibold text-blue-500">{n}</Text>
      </View>
      <View className="flex-1">
        <Text className="text-lg font-semibold text-black dark:text-white">
          {title}
        </Text>
        <Text className="mt-0.5 text-base text-gray-500 dark:text-gray-400">
          {children}
        </Text>
      </View>
    </View>
  );
}
