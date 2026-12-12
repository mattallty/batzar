import { FingerprintIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { passkeyOffered } from "../../auth/landing.ts";
import { addPasskeyHere } from "../../auth/passkeys.ts";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Action, Refusal } from "./parts.tsx";

/**
 * Offers a passkey on this device after the first sign-in of this browser by a provider or a code
 * (ADR-0012), then leads to `next`. Offered once per browser: the account page adds one at any time.
 */
export function PasskeyOffer({ next }: { next: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  useEffect(passkeyOffered, []);

  async function add(): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const failure = await addPasskeyHere();
    if (failure === undefined) {
      window.location.assign(next);
      return;
    }
    setError(failure);
    setBusy(false);
  }

  return (
    <div data-island="passkey-offer" className="mt-7 grid gap-3">
      <Refusal>{error}</Refusal>
      <Action
        icon={<FingerprintIcon />}
        working={busy}
        disabled={busy}
        onClick={() => {
          void add();
        }}
      >
        {busy ? "Waiting for your device…" : "Create a passkey"}
      </Action>
      <a
        href={next}
        className={cn(buttonVariants({ variant: "ghost" }), "h-11 text-muted-foreground")}
      >
        Not now
      </a>
    </div>
  );
}
