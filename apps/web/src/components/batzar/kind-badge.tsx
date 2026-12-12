import { kindShown } from "../../auth/inbox.ts";
import { Badge } from "@/components/ui/badge";

/** The kind of an Inbox item: amber for a Lease, blue for a Review, quiet for the rest. */
export function KindBadge({ kind, className }: { kind: string; className?: string }) {
  return (
    <Badge
      variant={
        kind.startsWith("lease") ? "lease" : kind.startsWith("review") ? "info" : "secondary"
      }
      className={className}
      data-kind={kind}
    >
      {kindShown(kind).name}
    </Badge>
  );
}
