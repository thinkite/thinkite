/** Delivers a sign-in verification code to an email address. */
export interface OtpMailer {
  send(email: string, otp: string): Promise<void>;
}

/**
 * Development only: prints the code where the developer running the
 * service can read it, instead of sending anything.
 */
export function consoleMailer(
  log: (line: string) => void = console.log,
): OtpMailer {
  return {
    async send(email, otp) {
      log(`[account] verification code for ${email}: ${otp}`);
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
    async send(email, otp) {
      const response = await send("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: options.from,
          to: [email],
          subject: `${otp} is your Thinkite code`,
          text: [
            `Your Thinkite verification code is ${otp}.`,
            "",
            "It expires in 5 minutes. If you didn't ask for it, you can ignore this email.",
          ].join("\n"),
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
