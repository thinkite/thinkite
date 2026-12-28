import { Alert } from "react-native";
import { account, messageOf } from "./account-instance";

type Device = { publicKey: string; name: string };
type Answer = { code: string } | "refuse" | "later";

/** The messages of devices that the user was asked about. */
const seen = new Set<string>();
let asking: string | null = null;

/** Asks for the code that a device shows which wants to join the account. */
export async function askToLetIn(device: Device): Promise<void> {
  if (asking !== null) return;
  asking = device.publicKey;
  try {
    let problem: string | undefined;
    for (;;) {
      const answer = await prompt(device.name, problem);
      if (answer === "later") return;
      if (answer === "refuse") return await refuse(device);
      if (answer.code.length !== 6) {
        problem = "Enter all 6 digits.";
        continue;
      }
      try {
        return await account.letIn(device.publicKey, answer.code);
      } catch (err) {
        problem = messageOf(err);
        // Another device was faster, or it gave up.
        if (!isWaiting(device)) {
          return Alert.alert("Device not added", problem);
        }
      }
    }
  } finally {
    for (const one of account.state.get().waiting) {
      if (one.publicKey === asking) seen.add(one.message);
    }
    asking = null;
    askAboutNew();
  }
}

/** Asks about each device once every time it wants to join, one by one. */
export function askAboutNew(): void {
  const { user, waiting } = account.state.get();
  if (user === null || asking !== null) return;
  const next = waiting.find((one) => !seen.has(one.message));
  if (next) void askToLetIn(next);
}

const isWaiting = ({ publicKey }: Device) =>
  account.state.get().waiting.some((one) => one.publicKey === publicKey);

const prompt = (name: string, problem?: string) =>
  new Promise<Answer>((resolve) =>
    Alert.prompt(
      "Add a new device?",
      problem ??
        `Enter the code shown on ${name} to share your API keys with it.`,
      [
        {
          text: "Add",
          isPreferred: true,
          onPress: (text?: string) =>
            resolve({ code: (text ?? "").replace(/\D/g, "") }),
        },
        { text: "This isn't my device", onPress: () => resolve("refuse") },
        { text: "Cancel", style: "cancel", onPress: () => resolve("later") },
      ],
      "plain-text",
      "",
      "number-pad",
    ),
  );

const refuse = ({ publicKey, name }: Device) =>
  new Promise<void>((resolve) =>
    Alert.alert(
      "Sign out this device?",
      `${name} won't get your API keys. If you don't know it, somebody may have access to your email, so change that password.`,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve() },
        {
          text: "Sign out",
          style: "destructive",
          onPress: () =>
            void account
              .removeDevice({ id: publicKey, publicKey })
              .catch((err: unknown) =>
                Alert.alert("Not signed out", messageOf(err)),
              )
              .finally(resolve),
        },
      ],
    ),
  );
