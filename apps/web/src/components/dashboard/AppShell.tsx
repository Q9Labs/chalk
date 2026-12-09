import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useCallback, useState, type ReactNode } from "react";

import type { ProfileDTO } from "../../lib/dashboard/contracts";
import { DashboardRequestError, errorMessage, signOut } from "../../lib/dashboard/client";
import { PrivacyNotice } from "../privacy/PrivacyNotice";
import { Avatar } from "../site/Avatar";
import { Icon } from "../site/Icon";
import { Lockup } from "../site/Lockup";
import { useSiteTheme } from "../site/theme";
import { AccountDialog } from "./AccountDialog";
import { ErrorPanel, Seg, useToast } from "./kit";
import { Menu, MenuItem } from "./menu";
import { useSession } from "./use-dashboard";

/** The server refused the session itself, so signing in again is the way forward; any other failure is the dashboard failing to open. */
const refusedSignIn = (failure: unknown): boolean => failure instanceof DashboardRequestError && (failure.status === 401 || failure.status === 403);

/** The signed-in dashboard: checks the session, then draws the top bar around the page. */
export function AppShell({ children }: { readonly children: ReactNode }) {
  const { profile, failure, retry } = useSession();
  // The router moves its location first and draws the next page once that page's code has loaded.
  const pending = useRouterState({ select: (state) => state.resolvedLocation !== undefined && state.location.pathname !== state.resolvedLocation.pathname });
  // The page draws its header and placeholders while the session check runs, so the first frame is never blank. Its
  // own reads wait on the same cookie, and a signed-out answer to either goes to sign-in.
  return (
    <div className="app">
      <TopBar profile={profile} dim={Boolean(failure)} />
      <main className="main" data-pending={pending || undefined} aria-busy={pending || undefined}>
        {failure ? (
          <div className="wrap">
            {refusedSignIn(failure) ? (
              <ErrorPanel
                title="We couldn’t check your sign-in"
                detail={errorMessage(failure)}
                onRetry={retry}
                more={
                  <a className="btn ol sm" href="/dashboard/sign-in">
                    Sign in
                  </a>
                }
              />
            ) : (
              <ErrorPanel title="Couldn’t open your dashboard" detail={errorMessage(failure)} onRetry={retry} />
            )}
          </div>
        ) : (
          <>
            {profile ? (
              <div className="wrap">
                <PrivacyNotice />
              </div>
            ) : null}
            {children}
          </>
        )}
      </main>
    </div>
  );
}

function TopBar({ profile, dim }: { readonly profile: ProfileDTO | null; readonly dim: boolean }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // A call, its sessions and their recordings all live under Home.
  const section = pathname.startsWith("/dashboard/developer") ? "developer" : pathname.startsWith("/dashboard/apps") ? "apps" : "home";
  return (
    <header className={dim ? "topb dim" : "topb"}>
      <Link to="/dashboard" activeOptions={{ exact: true }} aria-label="Chalk, Home">
        <Lockup />
      </Link>
      <nav className="ttabs" aria-label="Dashboard">
        <Link to="/dashboard" activeOptions={{ exact: true }} aria-label="Home" aria-current={section === "home" ? "page" : undefined}>
          <Icon name="home" size={16} />
          <span>Home</span>
        </Link>
        <Link to="/dashboard/apps" aria-label="AI apps" aria-current={section === "apps" ? "page" : undefined}>
          <Icon name="grid" size={16} />
          <span>AI apps</span>
        </Link>
        <Link to="/dashboard/developer" aria-label="Developer" aria-current={section === "developer" ? "page" : undefined}>
          <Icon name="code" size={16} />
          <span>Developer</span>
        </Link>
      </nav>
      <div className="acct">
        <Link to="/docs" className="docs">
          <Icon name="book" size={16} />
          Docs
        </Link>
        {profile ? <AccountMenu profile={profile} /> : null}
      </div>
    </header>
  );
}

function AccountDetails({ profile }: { readonly profile: ProfileDTO }) {
  return (
    <div className="mhd">
      <Avatar name={profile.name} size={36} />
      <div>
        <b>{profile.name}</b>
        <small>{profile.email}</small>
      </div>
    </div>
  );
}

function AppearanceRow() {
  const { theme, setTheme } = useSiteTheme();
  return (
    <div className="mrow" role="group" aria-labelledby="appearance-label">
      <span id="appearance-label">
        <Icon name={theme === "dark" ? "moon" : "sun"} />
        Appearance
      </span>
      <Seg
        small
        labelledBy="appearance-label"
        options={[
          ["dark", "Dark"],
          ["light", "Light"],
        ]}
        value={theme}
        onChange={setTheme}
      />
    </div>
  );
}

function AccountMenu({ profile }: { readonly profile: ProfileDTO }) {
  const navigate = useNavigate();
  const toast = useToast();
  const [settings, setSettings] = useState(false);
  const closeSettings = useCallback(() => setSettings(false), []);
  async function leave() {
    try {
      await signOut();
      void navigate({ to: "/dashboard/sign-in" });
    } catch (error) {
      toast(errorMessage(error), { icon: "alert" });
    }
  }
  return (
    <>
      <Menu
        label={`Account: ${profile.name}`}
        trigger={({ open, toggle }) => (
          <button type="button" className="avb" aria-haspopup="menu" aria-expanded={open} aria-label={`Account: ${profile.name}`} onClick={toggle}>
            <Avatar name={profile.name} size={32} />
          </button>
        )}
      >
        {(close) => (
          <>
            <AccountDetails profile={profile} />
            <div className="msep" />
            <AppearanceRow />
            <div className="msep" />
            <MenuItem
              icon="sliders"
              onSelect={() => {
                close();
                setSettings(true);
              }}
            >
              Settings
            </MenuItem>
            <MenuItem
              icon="logout"
              onSelect={() => {
                close();
                void leave();
              }}
            >
              Sign out
            </MenuItem>
          </>
        )}
      </Menu>
      {settings ? <AccountDialog onClose={closeSettings} /> : null}
    </>
  );
}
