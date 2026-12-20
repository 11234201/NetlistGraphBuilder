import { SHOW_PATH_POLICY } from "./show_path.js";
import { PROVIDER_LIMITS } from "./data_provider.js";
import { normalizeViewDepth } from "./view_query.js";

function invalid(message, cause) {
  throw Object.assign(new Error(message, { cause }), { code: "INVALID_ARGUMENT" });
}

function parseList(value, maximum, single) {
  if (value === undefined) return [];
  let items;
  try {
    items = single && !value.trimStart().startsWith("[") ? [value] : JSON.parse(value);
  } catch (error) {
    invalid("Expected a JSON array of identifiers", error);
  }
  // A single structured endpoint returned by path find may itself be
  // JSON. A tuple containing a boolean cannot be a list of string keys.
  if (single && Array.isArray(items) && items.length === 5 && typeof items[3] === "boolean" &&
      [0, 1, 2, 4].every(i => typeof items[i] === "string" && items[i])) return [JSON.stringify(items)];
  if (!Array.isArray(items) || items.length > maximum || items.some(item => typeof item !== "string" || !item))
    invalid("Expected up to " + maximum + " non-empty identifiers" +
      (single ? ". Wrap composite endpoint keys in an outer list with JSON.stringify([key])." : ""));
  return items;
}

export function parseOccurrence(value) {
  return value === undefined ? undefined : parseList(value, PROVIDER_LIMITS.maxOccurrenceDepth, false);
}

export function parseNavigationList(value) {
  return parseList(value, SHOW_PATH_POLICY.maximumEndpoints, true);
}

export function parseFocusDepths(opts, view = {}) {
  if (opts.fanin === undefined && opts.fanout === undefined) return {};
  const depths = {};
  for (const key of ["fanin", "fanout"]) {
    const value = opts[key] ?? view[key];
    if (value === undefined) continue;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid("Depth must be an unsigned integer");
    depths[key + "Depth"] = normalizeViewDepth(value);
  }
  return depths;
}
