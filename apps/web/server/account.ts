import { z } from "zod";
import type { DashboardEnvironment } from "./config";
import type { Engine } from "./engine";
import { run } from "./engine";
import type { Identity } from "./identity";
import { readCookie, seal, unseal, writeCookie } from "./cookies";
import { json } from "./http";
import type { AccountAction, AccountDTO } from "../src/lib/dashboard/account-contracts";

// The dashboard has no database of its own, so the chosen call name lives in a cookie on this browser. It outlives the
// session on purpose: signing in again keeps it, and it only applies to the account that chose it.
const CALL_NAME_SECONDS = 400 * 24 * 60 * 60;
const savedCallName = z.object({ owner: z.string(), name: z.string().min(1) });
const owner = (person: Identity) => `${person.provider}:${person.userId}`;
const signInName = (person: Identity) => person.name || person.email;

/** The name others see when this person joins from the dashboard: the one they chose, else their sign-in name. */
export async function callName(request: Request, env: DashboardEnvironment, person: Identity): Promise<string> {
  const value = readCookie(request, env, "call_name");
  if (!value) return signInName(person);
  const saved = savedCallName.safeParse(await unseal(value, env.SESSION_SECRET, "call_name").catch(() => null));
  return saved.success && saved.data.owner === owner(person) ? saved.data.name : signInName(person);
}

export async function accountPage(engine: Engine, request: Request, env: DashboardEnvironment, person: Identity): Promise<AccountDTO> {
  const tenant = await run(engine.api.tenants.getTenant({ params: { tenant_id: engine.tenantId } }));
  return { workspaceName: tenant.name, callName: await callName(request, env, person), signInName: signInName(person) };
}

/** Changes only the names the action carries. A call name of `null`, or the sign-in name itself, goes back to following the sign-in name. */
export async function accountMutation(engine: Engine, request: Request, env: DashboardEnvironment, person: Identity, action: AccountAction): Promise<Response> {
  const params = { tenant_id: engine.tenantId };
  const current = await run(engine.api.tenants.getTenant({ params }));
  const rename = action.workspaceName !== undefined && action.workspaceName !== current.name;
  const tenant = rename ? await run(engine.api.tenants.updateTenant({ params, payload: { name: action.workspaceName } })) : current;
  const follows = action.callName === null || action.callName === signInName(person);
  const chosen = follows ? signInName(person) : (action.callName ?? (await callName(request, env, person)));
  const response = json({ workspaceName: tenant.name, callName: chosen, signInName: signInName(person) } satisfies AccountDTO);
  if (follows) writeCookie(response, env, "call_name", "", 0);
  else if (action.callName) writeCookie(response, env, "call_name", await seal({ owner: owner(person), name: action.callName }, env.SESSION_SECRET, "call_name"), CALL_NAME_SECONDS);
  return response;
}
