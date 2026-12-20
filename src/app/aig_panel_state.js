const inspectorTabs = ["connections", "analysis", "source"];
const validTab = tab => inspectorTabs.includes(tab) ? tab : "connections";
const validPage = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function resetAigInspectorPages(inspector) {
  return { tab: validTab(inspector?.tab), page: 0 };
}

// Keep the active page in the existing archive field. Only inactive lists
// need a bookmark, and the bookmarks belong to one selected object.
export function selectAigInspectorTab(inspector, tab) {
  const next = validTab(tab);
  if (next === inspector.tab) return inspector;
  const otherPages = { ...inspector.otherPages, [inspector.tab]: inspector.page };
  const page = otherPages[next] ?? 0;
  delete otherPages[next];
  return { ...inspector, tab: next, page, otherPages };
}

function restoreInspector(saved, resetCi) {
  const inspector = resetAigInspectorPages(saved);
  if (saved?.mapping) inspector.mapping = saved.mapping;
  if (!resetCi || inspector.tab !== "analysis") inspector.page = validPage(saved?.page);
  for (const tab of inspectorTabs) {
    if (tab === inspector.tab || (resetCi && tab === "analysis")) continue;
    const page = validPage(saved?.otherPages?.[tab]);
    if (page) (inspector.otherPages ??= {})[tab] = page;
  }
  const legacyCiPage = inspector.tab === "analysis" && inspector.page > 0 && saved?.ciExpanded === undefined;
  if (!resetCi && (saved?.ciExpanded === true || legacyCiPage)) inspector.ciExpanded = true;
  if (!resetCi && saved?.ciExpanded === false) inspector.ciExpanded = false;
  return inspector;
}

const categories = ["reconvergence", "block"];
const sections = ["witness", "path-a", "path-b", "union", "uses", "root-uses", "taps"];
const text = value => typeof value === "string";
const page = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value && typeof value === "object" && !Array.isArray(value);
const oneOf = values => value => values.includes(value);
const nullable = validate => value => value === null || validate(value);

function readMapping(value) {
  if (!record(value) || !text(value.nodeId) || typeof value.inverted !== "boolean") return null;
  const mapping = { nodeId: value.nodeId, inverted: value.inverted };
  if (text(value.signalId) && text(value.name) && ["driver", "output"].includes(value.usage)) {
    Object.assign(mapping, { signalId: value.signalId, name: value.name, usage: value.usage });
    if (typeof value.conflict === "boolean") mapping.conflict = value.conflict;
  } else if (text(value.id)) {
    mapping.id = value.id;
    if (text(value.label)) mapping.label = value.label;
    if (typeof value.alias === "boolean") mapping.alias = value.alias;
    if (text(value.generatedFor)) mapping.generatedFor = value.generatedFor;
  } else return null;
  for (const key of ["line", "column"]) if (page(value[key])) mapping[key] = value[key];
  return mapping;
}

// Session data is untrusted. Read only recognized fields, and report field
// names rather than copying user queries or entire saved panels to the log.
export function normalizePanels(value, { resetCi = false, onInvalid } = {}) {
  const invalid = [];
  function fields(name, rules, result = {}, saved = value?.[name]) {
    if (saved === undefined) return result;
    if (!record(saved)) { invalid.push(name); return result; }
    for (const [field, validate] of Object.entries(rules)) {
      if (saved[field] === undefined) continue;
      if (validate(saved[field])) result[field] = saved[field];
      else invalid.push(name + "." + field);
    }
    return result;
  }
  const navigator = fields("navigator", {
    tab: oneOf(["design", "objects", "analysis", "names", "path"]),
    type: oneOf(["ports", "all", "pi", "po", "and", "constant"]), query: text, nameQuery: text,
    analysisFilter: oneOf(["all", "critical", "fanout"]), sort: oneOf(["name", "depth", "fanout"]), page
  }, { tab: "design", type: "ports", query: "", analysisFilter: "all", sort: "name", page: 0 });
  const inspector = fields("inspector", { tab: oneOf(inspectorTabs), page, ciExpanded: x => typeof x === "boolean" });
  const analysis = fields("analysis", { category: oneOf(categories), type: oneOf(["all", "xor", "xnor", "mux"]),
    page, otherPage: page, detailPage: page, detailSection: nullable(oneOf(sections)), selectedId: nullable(text)
  }, { category: "reconvergence", type: "all", page: 0, detailPage: 0, selectedId: null });
  for (const [name, target, field, keys] of [["inspector", inspector, "otherPages", inspectorTabs],
    ["analysis", analysis, "detailPages", sections], ["analysis", analysis, "objectRelatedPages", categories],
    ["analysis", analysis, "resultRelatedPages", categories]]) {
    const saved = value?.[name]?.[field];
    if (saved !== undefined) target[field] = fields(name + "." + field, Object.fromEntries(keys.map(key => [key, page])), {}, saved);
  }
  if (value?.inspector?.mapping != null) {
    inspector.mapping = readMapping(value.inspector.mapping);
    if (!inspector.mapping) invalid.push("inspector.mapping");
  }
  if (invalid.length) onInvalid?.({ invalidCount: invalid.length, fields: invalid.slice(0, 8) });
  return { navigator, inspector: restoreInspector(inspector, resetCi), analysis };
}
export const defaultPanels = () => normalizePanels();
