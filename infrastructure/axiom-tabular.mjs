const AXIOM_URL = "https://api.axiom.co/v1/datasets/_apl?format=tabular";

/** literal quotes a value as an APL string. */
export const literal = (value) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

const malformed = () => {
  throw new Error("Axiom returned a malformed tabular response");
};

// A partial, estimated or erroring answer is not a complete count.
function checkStatus(status) {
  if (status?.isPartial || status?.isEstimate || status?.messages?.some((m) => m.priority === "error")) malformed();
}

function onlyTable(body) {
  const tables = body?.tables;
  if (!Array.isArray(tables) || tables.length !== 1) malformed();
  const [table] = tables;
  if (!Array.isArray(table?.fields) || !Array.isArray(table?.columns)) malformed();
  return table;
}

function fieldNames(fields, names) {
  const found = fields.map((f) => f?.name);
  if (found.length !== names.length || new Set(found).size !== names.length || !names.every((n) => found.includes(n))) malformed();
  return found;
}

function checkColumns(columns, width) {
  if (columns.length !== width || !columns.every((c) => Array.isArray(c) && c.length === columns[0].length)) malformed();
}

/**
 * tabularRows reads Axiom's one-table tabular answer as rows keyed by field name. It throws on a partial, estimated or
 * erroring answer, or on fields other than exactly `names`, so a bad answer never reads as no rows. Callers check values.
 */
export function tabularRows(body, names) {
  checkStatus(body?.status);
  const table = onlyTable(body);
  const fields = fieldNames(table.fields, names);
  checkColumns(table.columns, names.length);
  return table.columns[0].map((_, i) => Object.fromEntries(fields.map((name, j) => [name, table.columns[j][i]])));
}

/** queryTabular runs one APL query over a window and returns Axiom's parsed answer. Its errors name neither token nor dataset. */
export async function queryTabular({ fetchImpl = fetch, token, dataset, apl, startTime, endTime }) {
  let response;
  try {
    response = await fetchImpl(AXIOM_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ apl, startTime, endTime }),
    });
  } catch {
    throw new Error("Axiom query request failed");
  }
  if (!response.ok) {
    // Axiom answers a bad query with a JSON reason. Keep the first line only: the rest echoes the submitted APL.
    let reason = "";
    try {
      const body = JSON.parse(await response.text());
      const raw = body?.detail?.message ?? body?.message;
      if (typeof raw === "string") reason = raw.split("\n", 1)[0].replaceAll(dataset, "<dataset>").replaceAll(token, "<token>").slice(0, 200);
    } catch {}
    throw new Error(`Axiom query answered HTTP ${response.status}${reason ? `: ${reason}` : ""}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error("Axiom returned invalid JSON");
  }
}
