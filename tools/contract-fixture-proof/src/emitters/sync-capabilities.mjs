// @ts-check

/**
 * Checks the capability list, the reserved subset and the default role bundles of the sync v1 contract.
 * @param {Record<string, any>} contract
 */
export function validateCapabilities({ capabilities, reservedCapabilities, policy, commands, operations }) {
  requireNames(capabilities, "capabilities");
  // A reserved capability stays valid in a stored role, but nothing checks it.
  requireNames(reservedCapabilities, "reservedCapabilities", capabilities);
  for (const [role, bundle] of Object.entries(policy.defaultRoleCapabilities)) requireNames(bundle, `policy.defaultRoleCapabilities.${role}`, capabilities);
  // The SDK names the capability behind a refused command, so each command says what it needs.
  for (const { name, capability, authorization } of [...commands, ...operations]) {
    if (authorization !== "self" || capability) requireNames([capability], `${name}.capability`, capabilities);
  }
}

/**
 * @param {unknown} names
 * @param {string} path
 * @param {string[]} [known]
 */
function requireNames(names, path, known) {
  if (!Array.isArray(names) || new Set(names).size !== names.length || names.some((name) => typeof name !== "string" || !/^[a-zA-Z]+(?:\.[a-zA-Z]+)?$/u.test(name))) {
    throw new Error(`Invalid sync v1 contract: ${path} must be a list of distinct capability names`);
  }
  const unknown = known ? names.filter((name) => !known.includes(name)) : [];
  if (unknown.length > 0) throw new Error(`Invalid sync v1 contract: ${path} names an unknown capability: ${unknown.join(", ")}`);
}
