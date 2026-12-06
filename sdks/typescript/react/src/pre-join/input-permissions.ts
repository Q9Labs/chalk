import { useEffect, useState } from "react";

/**
 * `checking` reads the browser's permission, `ask` waits for the visitor to turn devices on, `requesting` waits for the browser prompt,
 * `blocked` means the browser refuses, and `granted` means the preview can run.
 */
export type PreJoinAccess = "checking" | "ask" | "requesting" | "blocked" | "granted";
export type InputPermissions = { readonly microphone?: PermissionState; readonly camera?: PermissionState };

export function useInputPermissions(): { readonly access: PreJoinAccess; readonly setAccess: (access: PreJoinAccess) => void; readonly inputPermissions: InputPermissions } {
  const [access, setAccess] = useState<PreJoinAccess>("checking");
  const [inputPermissions, setInputPermissions] = useState<InputPermissions>({});

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [subscription] Read the camera and microphone permission and follow its changes; remove the listeners and ignore late answers on cleanup.
  useEffect(() => {
    let cancelled = false;
    const statuses: Array<readonly ["camera" | "microphone", PermissionStatus]> = [];
    const settle = () => {
      if (cancelled) return;
      const states = statuses.map(([, status]) => status.state);
      setInputPermissions(Object.fromEntries(statuses.map(([name, status]) => [name, status.state])));
      const next = states.includes("denied") ? "blocked" : states.every((state) => state === "granted") ? "granted" : "ask";
      setAccess((current) => (current === "requesting" ? current : next));
    };
    void (async () => {
      try {
        for (const name of ["camera", "microphone"] as const) statuses.push([name, await navigator.permissions.query({ name })]);
      } catch {
        // Firefox cannot query camera permission. Device labels appear only once access exists, so they stand in for the answer.
        const known = (await navigator.mediaDevices?.enumerateDevices().catch(() => [])) ?? [];
        if (!cancelled) setAccess(known.some((device) => device.label !== "") ? "granted" : "ask");
        return;
      }
      for (const [, status] of statuses) status.addEventListener("change", settle);
      settle();
    })();
    return () => {
      cancelled = true;
      for (const [, status] of statuses) status.removeEventListener("change", settle);
    };
  }, []);

  return { access, setAccess, inputPermissions };
}
