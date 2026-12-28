/** What a code is good for. */
export type OtpPurpose = "sign-in" | "start-over" | "delete-account";

/** Delivers a code to an email address. */
export interface OtpMailer {
  send(email: string, otp: string, purpose?: OtpPurpose): Promise<void>;
}

const textOf: Record<OtpPurpose, (otp: string) => [string, string[]]> = {
  "sign-in": (otp) => [
    `${otp} is your Thinkite code`,
    [
      `Your Thinkite verification code is ${otp}.`,
      "",
      "It expires in 5 minutes. If you didn't ask for it, you can ignore this email.",
    ],
  ],
  "start-over": (otp) => [
    `${otp} is your code to start over with Thinkite`,
    [
      "Somebody wants to start over with your Thinkite account. This signs out all your other devices and deletes the API keys in your account.",
      "",
      `If that is you, enter this code: ${otp}`,
      "",
      "It expires in 10 minutes. Don't give it to anybody. If it wasn't you, ignore this email, and nothing happens. Then remove devices you don't know in Thinkite, under Settings, Account.",
    ],
  ],
  "delete-account": (otp) => [
    `${otp} is your code to delete your Thinkite account`,
    [
      "Somebody wants to delete your Thinkite account. This signs out all your devices and deletes the API keys in your account.",
      "",
      `If that is you, enter this code: ${otp}`,
      "",
      "It expires in 10 minutes. Don't give it to anybody. If it wasn't you, ignore this email, and nothing happens.",
    ],
  ],
};

/**
 * Development only: prints the code where the developer running the
 * service can read it, instead of sending anything.
 */
export function consoleMailer(
  log: (line: string) => void = console.log,
): OtpMailer {
  return {
    async send(email, otp, purpose = "sign-in") {
      const what = purpose === "sign-in" ? "verification" : purpose;
      log(`[account] ${what} code for ${email}: ${otp}`);
    },
  };
}

/**
 * Sends through Resend's HTTP API. A failed send throws; the caller
 * decides what a lost email means (the user asks for another code).
 */
export function resendMailer(options: {
  apiKey: string;
  /** e.g. `Thinkite <login@thinkite.dev>`; the domain must be verified
   *  with Resend. */
  from: string;
  fetch?: typeof fetch;
}): OtpMailer {
  const send = options.fetch ?? fetch;
  return {
    async send(email, otp, purpose = "sign-in") {
      const [subject, lines] = textOf[purpose](otp);
      const response = await send("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: options.from,
          to: [email],
          subject,
          text: lines.join("\n"),
        }),
      });
      if (!response.ok) {
        throw new Error(
          `Resend refused the email: HTTP ${response.status} ${await response.text()}`,
        );
      }
    },
  };
}
