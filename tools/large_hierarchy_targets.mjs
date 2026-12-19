import { createRequire } from "node:module";
import { PROVIDER_HIERARCHY_POLICY } from "../src/application/provider_hierarchy.js";

// Exact Nangate45 cells used by the registered bp_quad mapping. In particular
// an arbitrary leaf or a black box whose name ends in _X1 is not evidence.
const standard = new Set([
  "AND2", "AND3", "AND4", "AOI21", "AOI22", "AOI211", "AOI221", "AOI222", "BUF",
  "DFF", "DFFR", "DFFS", "INV", "MUX2", "NAND2", "NAND3", "NAND4", "NOR2", "NOR3", "NOR4",
  "OAI21", "OAI22", "OAI33", "OAI211", "OAI221", "OAI222", "OR2", "OR3", "OR4", "XNOR2", "XOR2"
].map(name => name + "_X1"));

function check(ok, message, code = "corpus.index-mismatch") {
  if (!ok) throw Object.assign(new Error(message), { code });
}

// Count reachable instances, not definition rows. The reverse postorder
// propagates each parent's full multiplicity before visiting its children.
export function auditHierarchy(entry, metadata, definitions, groups) {
  check(entry.hierarchical && entry.topModule === metadata?.top && entry.sha256 === metadata.sha256,
    "Hierarchy index identity does not match the verified manifest");
  const modules = new Map(definitions.map(row => [row.name, { ...row, rows: [], copies: 0 }]));
  for (const row of groups) {
    const owner = modules.get(row.module);
    check(owner && Number.isSafeInteger(row.n) && row.n > 0, "Invalid cell owner or multiplicity");
    check(row.child === null ? !modules.has(row.type) : row.child === row.type, "Invalid child definition");
    owner.rows.push(row);
  }
  const order = [], active = new Set(), done = new Set();
  function visit(name) {
    if (done.has(name)) return;
    const mod = modules.get(name);
    check(mod && !active.has(name), "Missing or recursive hierarchy definition");
    active.add(name);
    let leaves = 0, children = 0;
    for (const row of mod.rows) {
      if (row.child === null) leaves += row.n;
      else { children += row.n; visit(row.child); }
    }
    check(mod.leaf_count === leaves && mod.child_count === children, "Inconsistent hierarchy counts");
    active.delete(name);
    done.add(name);
    order.push(mod);
  }
  visit(entry.topModule);
  const counts = new Map();
  modules.get(entry.topModule).copies = 1;
  for (const mod of order.reverse()) {
    check(Number.isSafeInteger(mod.copies), "Hierarchy multiplicity overflow");
    for (const { type, child, n } of mod.rows) {
      if (child === null) counts.set(type, (counts.get(type) || 0) + mod.copies * n);
      else modules.get(child).copies += mod.copies * n;
    }
  }
  let standardCells = 0, macroCells = 0, unknownCells = 0;
  for (const [type, n] of counts) {
    if (standard.has(type)) standardCells += n;
    else if (/^fakeram45_\d+x\d+$/.test(type)) macroCells += n;
    else unknownCells += n;
  }
  const expandedCells = standardCells + macroCells + unknownCells;
  check(Number.isSafeInteger(expandedCells) && expandedCells === metadata.expanded_cells,
    "Expanded counts disagree with the index");
  check(standardCells >= Math.max(1_000_000, entry.expectedMinCells),
    "Expected at least one million mapped standard cells excluding macros and unknown types", "corpus.insufficient-standard-cells");
  return { moduleCount: order.length, expandedCells, standardCells, macroCells, unknownCells,
    byType: Object.fromEntries(counts) };
}

// Match the provider's first page order. Pick the most populated repeated
// definition for Compare, then a small parent whose children can be opened
// from the diagram. Both sides must expose the same connected output pin.
export function selectHierarchyPairs(topModule, directory, findOutput) {
  const root = { moduleName: topModule, occurrencePath: [] };
  const child = (parent, row) => ({ moduleName: row.child, occurrencePath: [...parent.occurrencePath, row.name] });
  function pair(parent, page) {
    const siblings = new Map();
    for (const row of page) {
      if (!siblings.has(row.child)) siblings.set(row.child, []);
      siblings.get(row.child).push(row);
    }
    const repeated = [...siblings.values()].filter(rows => rows.length > 1 && rows[0].leaf_count > 0);
    for (const [a, b] of repeated.sort(([a], [b]) => b.leaf_count - a.leaf_count)) {
      const output = findOutput(a.child);
      if (output) return { parent, left: child(parent, a), right: child(parent, b), ...output };
    }
  }
  const top = directory(topModule);
  const first = pair(root, top);
  check(first, "Missing a visible repeated module with a connected output", "corpus.targets-unavailable");
  const seen = new Set();
  const size = row => row.leaf_count + row.child_count;
  for (const row of [...top].sort((a, b) => size(a) - size(b))) {
    if (row.child_count < 2 || seen.has(row.child)) continue;
    seen.add(row.child);
    const deep = pair(child(root, row), directory(row.child));
    if (deep) return { ...first, deep };
  }
  check(false, "Missing a nested pair of visible instances", "corpus.targets-unavailable");
}

export function readHierarchyTargets(indexPath, entry) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(indexPath, { readOnly: true, allowExtension: false, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    const stats = auditHierarchy(entry, db.prepare("SELECT * FROM metadata").get(),
      db.prepare("SELECT * FROM modules").all(),
      db.prepare("SELECT module,type,child,count(*) AS n FROM cells GROUP BY module,type,child").iterate());
    const page = db.prepare(`SELECT c.name,c.child,m.child_count,m.leaf_count FROM cells c
      JOIN modules m ON m.name=c.child WHERE c.module=? ORDER BY c.child,c.name LIMIT ?`);
    const outputs = db.prepare(`SELECT c.name AS cell,c.type,p.pin FROM cells c
      JOIN pins p ON p.module=c.module AND p.cell=c.name
      WHERE c.module=? AND c.child IS NULL AND p.direction='output' AND p.net IS NOT NULL
      AND EXISTS (SELECT 1 FROM pins t INDEXED BY net_pin
        WHERE t.module=p.module AND t.net=p.net AND t.direction='input' AND t.cell!=p.cell)
      ORDER BY c.name,p.pin`);
    const pairs = selectHierarchyPairs(entry.topModule, name => page.all(name, PROVIDER_HIERARCHY_POLICY.pageSize), name => {
      for (const { cell, type, pin } of outputs.iterate(name))
        if (standard.has(type) && [cell, pin].every(id => /^[A-Za-z_]\w*$/.test(id))) return { cell, pin };
    });
    return { ...stats, ...pairs };
  } finally { db.close(); }
}
