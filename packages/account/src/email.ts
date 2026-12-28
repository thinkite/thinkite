import type { SignIn } from "./sign-in-notice.ts";

/** What a code is good for. */
export type OtpPurpose = "sign-in" | "delete-account";

export interface OtpMailer {
  /** Delivers a code to an email address. */
  send(email: string, otp: string, purpose?: OtpPurpose): Promise<void>;
  /** Says that somebody signed in to the account. */
  tellSignIn(email: string, what: SignIn): Promise<void>;
}

const textOf: Record<OtpPurpose, (otp: string) => [string, string[]]> = {
  "sign-in": (otp) => [
    `${otp} is your Thinkite code`,
    [
      `Your Thinkite verification code is ${otp}.`,
      "",
      "It expires in 5 minutes. Don't give it to anybody: whoever has it can control your computers. If you didn't ask for it, ignore this email.",
    ],
  ],
  "delete-account": (otp) => [
    `${otp} is your code to delete your Thinkite account`,
    [
      "Somebody wants to delete your Thinkite account. This signs out all your devices.",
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
    async tellSignIn(email, { title, text }) {
      log(`[account] to ${email}: ${title}. ${text}`);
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
  const send = async (email: string, subject: string, text: string) => {
    const response = await (options.fetch ?? fetch)(
      "https://api.resend.com/emails",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: options.from,
          to: [email],
          subject,
          text,
        }),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Resend refused the email: HTTP ${response.status} ${await response.text()}`,
      );
    }
  };
  return {
    async send(email, otp, purpose = "sign-in") {
      const [subject, lines] = textOf[purpose](otp);
      await send(email, subject, lines.join("\n"));
    },
    tellSignIn: (email, { title, text }) =>
      send(email, `${title} to Thinkite`, text),
  };
}
