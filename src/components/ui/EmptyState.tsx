import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

export function EmptyState({
  action,
  className,
  icon,
  title,
}: {
  action?: ReactNode;
  className?: string;
  icon?: ReactNode;
  title?: string;
}) {
  return (
    <div className={cn("empty-panel", className)} role="status">
      {icon && <span className="empty-panel-icon" aria-hidden="true">{icon}</span>}
      {title && <strong className="empty-panel-title">{title}</strong>}
      {action && <div className="empty-panel-action">{action}</div>}
    </div>
  );
}
