import { z } from "zod";

/** The workspace is the Tenant; its name has the same room as a call's. */
export const workspaceNameMaxCodePoints = 120;
/** The engine takes up to 256 bytes for a participant name, and 64 code points always fit. */
export const callNameMaxCodePoints = 64;
const name = (most: number) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((value) => Array.from(value).length <= most, "Name is too long");

export const accountQuery = z.strictObject({});
/** Only the edited names. `callName: null` goes back to following the sign-in name. */
export const accountAction = z.strictObject({ action: z.literal("update-account"), workspaceName: name(workspaceNameMaxCodePoints).optional(), callName: name(callNameMaxCodePoints).nullable().optional() });
export type AccountAction = z.infer<typeof accountAction>;
/** `callName` is what others see when this person joins from the dashboard. Until they choose one it is `signInName`. */
export type AccountDTO = { workspaceName: string; callName: string; signInName: string };
export type AccountActionResults = { "update-account": AccountDTO };
