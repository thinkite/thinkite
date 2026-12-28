import { useSelector } from "@tanstack/react-store";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { CodeForm, EmailForm } from "@/components/SignInForms";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  type AccountStatus,
  accountKeys,
  sendCode,
  signIn,
  signInOpen,
} from "@/lib/account";
import { openSettings } from "@/lib/prefs";
import { queryClient } from "@/lib/query";

function Header({
  title,
  onBack,
  children,
}: {
  title: string;
  onBack?: () => void;
  children: ReactNode;
}) {
  return (
    <DialogHeader>
      <div className="flex items-center gap-2">
        {onBack && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back"
            className="-my-2 -ml-1.5"
            onClick={onBack}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <DialogTitle>{title}</DialogTitle>
      </div>
      <DialogDescription>{children}</DialogDescription>
    </DialogHeader>
  );
}

/** Gone with the dialog, so it opens on the first step. */
function Steps() {
  // Still there on the way back from the code.
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  if (sentTo === null) {
    return (
      <>
        <Header title="Sign in to Thinkite">
          Use the same account on your phone to reach this Mac from it.
        </Header>
        <EmailForm
          email={email}
          onChange={setEmail}
          send={async (address) => {
            await sendCode(address);
            setSentTo(address);
          }}
        />
      </>
    );
  }
  return (
    <>
      <Header title="Check your email" onBack={() => setSentTo(null)}>
        Enter the 6-digit code sent to {sentTo}.
      </Header>
      <CodeForm
        send={() => sendCode(sentTo)}
        signIn={async (code) => {
          const status = await signIn(sentTo, code);
          signInOpen.set(false);
          // Signing in changes nothing by itself: what it is for, the remote
          // control switch, is on that page.
          if (!status.remoteControl.enabled) openSettings("account");
        }}
      />
    </>
  );
}

export function SignInDialog() {
  const open = useSelector(signInOpen);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => signInOpen.set(next)}
      // While the user looks for the code, a stray click outside must not
      // lose this step.
      disablePointerDismissal
    >
      <DialogContent
        className="sm:max-w-sm"
        // The button that opened it is gone once signed in, and the focus
        // would go behind Settings. It goes to Settings itself.
        finalFocus={() => {
          const status = queryClient.getQueryData<AccountStatus>(
            accountKeys.status,
          );
          if (!status?.user) return true;
          document.getElementById("settings")?.focus();
          return false;
        }}
      >
        <Steps />
      </DialogContent>
    </Dialog>
  );
}
