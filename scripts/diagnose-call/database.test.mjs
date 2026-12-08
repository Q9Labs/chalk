// @ts-check
// How psql is told to verify the database's certificate. libpq has no default roots, so verify-full with no root file fails on a
// fresh machine, and libpq refuses the system roots with any weaker mode. The URLs here are made up.
import assert from "node:assert/strict";
import test from "node:test";
import { connectionEnv } from "./database.mjs";

const url = (/** @type {string} */ query) => `postgresql://reader:secret@db.example.test:5432/chalk${query}`;

test("verify-full with no root file reads the system's roots", () => {
  assert.equal(connectionEnv(url("?sslmode=verify-full"), {}).PGSSLROOTCERT, "system");
});

test("a root file named by the URL or the caller wins over the system's roots", () => {
  assert.equal(connectionEnv(url("?sslmode=verify-full&sslrootcert=/etc/ca.pem"), {}).PGSSLROOTCERT, "/etc/ca.pem");
  assert.equal(connectionEnv(url("?sslmode=verify-full"), { PGSSLROOTCERT: "/home/ca.pem" }).PGSSLROOTCERT, "/home/ca.pem");
});

test("verify-full set by the caller's environment reads the system's roots too", () => {
  assert.equal(connectionEnv(url(""), { PGSSLMODE: "verify-full" }).PGSSLROOTCERT, "system");
});

test("weaker modes get no system roots, because libpq refuses them there", () => {
  for (const mode of ["require", "verify-ca", "prefer", "disable"]) assert.equal(connectionEnv(url(`?sslmode=${mode}`), {}).PGSSLROOTCERT, undefined, mode);
  assert.equal(connectionEnv(url(""), {}).PGSSLROOTCERT, undefined);
});

test("the read stays read-only and the password stays out of argv", () => {
  const env = connectionEnv(url("?sslmode=verify-full"), {});
  assert.equal(env.PGPASSWORD, "secret");
  assert.match(String(env.PGOPTIONS), /default_transaction_read_only=on/u);
});
