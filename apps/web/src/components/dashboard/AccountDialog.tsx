import { useEffect, useState, type ReactNode } from "react";

import { callNameMaxCodePoints, workspaceNameMaxCodePoints, type AccountDTO } from "../../lib/dashboard/account-contracts";
import { act, errorMessage, readPage } from "../../lib/dashboard/client";
import { Icon } from "../site/Icon";
import { Dialog } from "./Dialog";
import { Sk, useToast } from "./kit";

/** The typed text, or the previous text when the new one goes past the limit and isn't shorter. */
function within(most: number, next: string, current: string): string {
  const length = Array.from(next).length;
  return length <= most || length <= Array.from(current).length ? next : current;
}

type FieldProps = { readonly id: string; readonly label: string; readonly help: ReactNode; readonly empty: string; readonly most: number; readonly value: string | null; readonly bad: boolean; readonly onChange: (value: string) => void };

function NameField({ id, label, help, empty, most, value, bad, onChange }: FieldProps) {
  return (
    <div className="field">
      <label className="lbl" htmlFor={id}>
        {label}
      </label>
      {value === null ? <Sk width="100%" height={44} radius="var(--corner-pill)" /> : <input id={id} className={bad ? "inp bad" : "inp"} value={value} autoComplete="off" aria-invalid={bad} aria-describedby={`${id}-help`} onChange={(event) => onChange(within(most, event.target.value, value))} />}
      {bad ? (
        <p className="err" id={`${id}-help`}>
          <Icon name="alert" />
          {empty}
        </p>
      ) : (
        <p className="help" id={`${id}-help`}>
          {help}
        </p>
      )}
    </div>
  );
}

/** The workspace's name and the name this person goes by in calls they join from the dashboard. */
export function AccountDialog({ onClose }: { readonly onClose: () => void }) {
  const [saved, setSaved] = useState<AccountDTO | null>(null);
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [call, setCall] = useState<string | null>(null);
  const [bad, setBad] = useState<"workspace" | "call" | null>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  useEffect(() => {
    let current = true;
    readPage("account", {}).then(
      (account) => {
        if (!current) return;
        setSaved(account);
        setWorkspace(account.workspaceName);
        setCall(account.callName);
      },
      (error: unknown) => {
        if (!current) return;
        toast(errorMessage(error), { icon: "alert" });
        onClose();
      },
    );
    return () => {
      current = false;
    };
  }, [onClose, toast]);
  async function save() {
    if (!saved || workspace === null || call === null) return;
    const workspaceName = workspace.trim();
    const callName = call.trim();
    if (!workspaceName || !callName) return setBad(workspaceName ? "call" : "workspace");
    setSaving(true);
    try {
      // Only what this dialog changed, so a stale snapshot never undoes another tab's save or trips a limit on an untouched name.
      const follow = callName === saved.signInName && saved.callName !== saved.signInName;
      await act("account", {
        action: "update-account",
        ...(workspaceName !== saved.workspaceName ? { workspaceName } : {}),
        ...(follow ? { callName: null } : callName !== saved.callName ? { callName } : {}),
      });
      onClose();
      toast("Settings saved");
    } catch (error) {
      toast(errorMessage(error), { icon: "alert" });
    } finally {
      setSaving(false);
    }
  }
  const usesSignInName = saved !== null && call?.trim() === saved.signInName;
  return (
    <Dialog
      title="Settings"
      icon="sliders"
      onClose={onClose}
      onSubmit={() => void save()}
      actions={
        <>
          <button type="button" className="btn gh" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn pri" disabled={saving || saved === null}>
            Save
          </button>
        </>
      }
    >
      <NameField
        id="workspace-name"
        label="Workspace name"
        help="AI apps you connect show this name."
        empty="Give your workspace a name."
        most={workspaceNameMaxCodePoints}
        value={workspace}
        bad={bad === "workspace"}
        onChange={(next) => {
          setWorkspace(next);
          setBad(null);
        }}
      />
      <NameField
        id="call-name"
        label="Your name in calls"
        help={
          saved === null || usesSignInName ? (
            "People see this when you join a call from here."
          ) : (
            <>
              People see this when you join a call from here.{" "}
              <button type="button" className="lnk" onClick={() => setCall(saved.signInName)}>
                Use {saved.signInName}
              </button>
            </>
          )
        }
        empty="Give yourself a name for calls."
        most={callNameMaxCodePoints}
        value={call}
        bad={bad === "call"}
        onChange={(next) => {
          setCall(next);
          setBad(null);
        }}
      />
    </Dialog>
  );
}
