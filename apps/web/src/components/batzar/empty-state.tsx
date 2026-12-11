import type { ComponentType, ReactNode } from "react";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";

/**
 * What a page shows when it has nothing to list yet: what would be here, and the one step that
 * fills it. An empty page is an invitation to act, not an apology.
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: ComponentType;
  title: string;
  description: ReactNode;
  /** The action that fills the page: a button, a link or a command to copy. */
  children?: ReactNode;
}) {
  return (
    <Empty className="border border-dashed">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children !== undefined && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  );
}
