import React from "react";

import { ChalkBadge, type ChalkTone } from "../chalk-ui";

interface ArtifactStatusProps {
  readonly detail: string;
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly status: string;
  readonly tone: ChalkTone;
}

export function ArtifactStatus({ detail, icon, label, status, tone }: ArtifactStatusProps): React.JSX.Element {
  return (
    <div className="flex items-start gap-2 text-xs">
      <span className="mt-0.5 text-[var(--chalk-app-text-muted)]" aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{label}</span>
          <StatusBadge label={status} tone={tone} />
        </div>
        <p className="mt-0.5 text-[var(--chalk-app-text-muted)]">{detail}</p>
      </div>
    </div>
  );
}

interface StatusBadgeProps {
  readonly label: string;
  readonly tone: ChalkTone;
}

export function StatusBadge({ label, tone }: StatusBadgeProps): React.JSX.Element {
  return <ChalkBadge tone={tone}>{label}</ChalkBadge>;
}
