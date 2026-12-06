export type ChalkTone = "neutral" | "accent" | "danger" | "success";
export type ChalkButtonVariant = "outline" | "solid" | "ghost";

export const CLASSIC_PANEL_CLASSES = "border border-[var(--chalk-app-line,var(--chalk-line))] bg-[var(--chalk-app-panel,var(--chalk-surface))]";

type ToneClasses = {
  readonly border: string;
  readonly text: string;
  readonly background: string;
};

const CLASSIC_TONE_CLASSES: Record<ChalkTone, ToneClasses> = {
  neutral: {
    border: "border-[var(--chalk-app-line-strong,var(--chalk-line))]",
    text: "text-[var(--chalk-app-text,var(--chalk-text))]",
    background: "bg-[var(--chalk-app-control,var(--chalk-surface))]",
  },
  accent: {
    border: "border-[var(--chalk-app-control-active-line,var(--chalk-focus))]",
    text: "text-[var(--chalk-app-control-active-line,var(--chalk-focus))]",
    background: "bg-[var(--chalk-app-control-active,var(--chalk-surface))]",
  },
  danger: {
    border: "border-[var(--chalk-app-danger,var(--chalk-danger))]",
    text: "text-[var(--chalk-app-danger,var(--chalk-danger))]",
    background: "bg-[var(--chalk-app-control,var(--chalk-surface))]",
  },
  success: {
    border: "border-[var(--chalk-app-success,var(--chalk-positive))]",
    text: "text-[var(--chalk-app-success,var(--chalk-positive))]",
    background: "bg-[var(--chalk-app-control,var(--chalk-surface))]",
  },
};

export function classicToneSurfaceClasses(tone: ChalkTone): string {
  const toneClasses = CLASSIC_TONE_CLASSES[tone];
  return `${toneClasses.border} ${toneClasses.background} ${toneClasses.text}`;
}

export function classicTonePanelClasses(tone: ChalkTone): string {
  const toneClasses = CLASSIC_TONE_CLASSES[tone];
  return `${toneClasses.border} ${toneClasses.text}`;
}
