import { DurableObject } from "cloudflare:workers";

// Chalk stops at 256 KiB, and so does the proof that reads the body back.
const MAX_BODY_BYTES = 262_144;
const MAX_REQUESTS = 500;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOKEN_PATH = new RegExp(`^/token/(${UUID})$`);
const LIST_PATH = new RegExp(`^/token/(${UUID})/requests$`);
const RAW_PATH = new RegExp(`^/token/(${UUID})/request/(${UUID})/raw$`);
const HOOK_PATH = new RegExp(`^/(${UUID})$`);

const empty = (status) => new Response(null, { status });

/** One proof run's catcher. All reads and writes of a run go through this one object, so a stored webhook is in the next list. */
export class Catcher extends DurableObject {
  async create(limit) {
    const { sql } = this.ctx.storage;
    sql.exec("create table catcher (request_limit integer not null)");
    sql.exec("create table requests (seq integer primary key autoincrement, uuid text not null unique, created_at text not null, headers text not null, body blob not null)");
    sql.exec("insert into catcher values (?)", limit);
    await this.ctx.storage.setAlarm(Date.now() + Number(this.env.KEEP_SECONDS) * 1000);
  }

  // A table exists only between create and delete, so an address nobody created stores nothing.
  #limit() {
    const { sql } = this.ctx.storage;
    if (sql.exec("select 1 from sqlite_master where name = 'catcher'").toArray().length === 0) return undefined;
    return sql.exec("select request_limit from catcher").one().request_limit;
  }

  add(headers, body) {
    const limit = this.#limit();
    if (limit === undefined) return 404;
    const { sql } = this.ctx.storage;
    if (sql.exec("select count(*) as held from requests").one().held >= limit) return 429;
    sql.exec("insert into requests (uuid, created_at, headers, body) values (?, ?, ?, ?)", crypto.randomUUID(), new Date().toISOString(), JSON.stringify(headers), body);
    return 204;
  }

  list() {
    if (this.#limit() === undefined) return undefined;
    const rows = this.ctx.storage.sql.exec("select uuid, created_at, headers, length(body) as size from requests order by seq desc").toArray();
    return rows.map((row) => ({ ...row, headers: JSON.parse(row.headers) }));
  }

  raw(uuid) {
    if (this.#limit() === undefined) return undefined;
    return this.ctx.storage.sql.exec("select body from requests where uuid = ?", uuid).toArray()[0]?.body;
  }

  async remove() {
    if (this.#limit() === undefined) return false;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return true;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

async function create(request, env) {
  const asked = Number((await request.json().catch(() => ({})))?.request_limit ?? MAX_REQUESTS);
  if (!Number.isInteger(asked) || asked < 1 || asked > MAX_REQUESTS) return empty(400);
  const uuid = crypto.randomUUID();
  await env.CATCHER.getByName(uuid).create(asked);
  return Response.json({ uuid }, { status: 201 });
}

async function keep(request, catcher) {
  if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return empty(413);
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return empty(413);
  // Cloudflare adds the sender's address and location; the proof has no use for them.
  const sent = [...request.headers].filter(([name]) => !/^(cf-|x-forwarded-|x-real-ip$)/.test(name));
  return empty(await catcher.add(Object.fromEntries(sent.map(([name, value]) => [name, [value]])), body));
}

async function route(request, env) {
  const { pathname } = new URL(request.url);
  const at = (pattern, method) => (request.method === method ? pattern.exec(pathname) : null);
  if (request.method === "POST" && pathname === "/token") return create(request, env);
  const hook = at(HOOK_PATH, "POST");
  if (hook) return keep(request, env.CATCHER.getByName(hook[1]));
  const listed = at(LIST_PATH, "GET");
  if (listed) {
    const data = await env.CATCHER.getByName(listed[1]).list();
    return data ? Response.json({ data }) : empty(404);
  }
  const raw = at(RAW_PATH, "GET");
  if (raw) {
    const body = await env.CATCHER.getByName(raw[1]).raw(raw[2]);
    return body ? new Response(body, { headers: { "Content-Type": "application/octet-stream" } }) : empty(404);
  }
  const removed = at(TOKEN_PATH, "DELETE");
  if (removed) return empty((await env.CATCHER.getByName(removed[1]).remove()) ? 204 : 404);
  return empty(404);
}

export default {
  async fetch(request, env) {
    const response = await route(request, env);
    response.headers.set("Cache-Control", "no-store");
    return response;
  },
};
