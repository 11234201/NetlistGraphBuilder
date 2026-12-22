// Pure text input boundary used by the embedded engine and Node workers.
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { detectQuickInputKind } from "../../src/contracts/file_input.js";
import { prepareLibertyImport } from "../../src/domains/netlist/liberty_import.js";
import { createSourceIdentity } from "../../src/persistence/source_identity.js";
import { importTimingSource, importTimingJson } from "../../src/domains/netlist/timing_import.js";
import { getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { isAigCiLevelText, readAigCiLevelRows } from "../../src/domains/aig/aig_ci_level_text.js";
import { readAigLevelRows } from "../../src/domains/aig/aig_level_text.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { jsonAttachmentKind } from "../../src/contracts/json_attachment.js";
import { parseJsonAttachmentText } from "../../src/foundation/json_error_location.js";

function validateTarget(design, target) {
  const item = target.module ? design.modules.find(m => m.name === target.module || m.displayName === target.module)
    : design.modules[0];
  if (!item) throw Object.assign(new Error("Module not found in netlist"), {code:"startup.module-not-found"});
  if (target.focus) {
    const focus = target.focus.replace(/^cell:/, "");
    if (!item.cells.some(cell => cell.instance === focus || cell.instanceDisplayName === focus))
      throw Object.assign(new Error("Focus cell not found in module"), {code:"startup.focus-not-found"});
  }
}

function parseGolden(input) {
  const { golden, ...candidate } = getLayoutGoldenState(input);
  return candidate;
}

export function parseTextInput(kind, text, name, target) {
  switch (kind) {
    case "auto": {
      const type = detectQuickInputKind(text, {name, deferJson:true});
      if (type === "attachment-json") return parseTextInput(type, text, name);
      if (type === "liberty") {
        const steps = prepareLibertyImport(text, {name});
        let step;
        do { step = steps.next(); } while (!step.done);
        return {kind:type, model:step.value};
      }
      return {kind:type, model:parseTextInput(type, text, name)};
    }
    case "netlist": {
      const parsed = parseVerilog(text);
      if (!parsed.modules.length)
        throw Object.assign(new Error("No module declarations found"), {code:"netlist.empty"});
      if (target) validateTarget(parsed, target);
      return { name, size:text.length, parsed, identity:createSourceIdentity(name, text) };
    }
    case "timing": return importTimingSource(text, {name});
    case "golden": return parseGolden(text);
    case "attachment-json": {
      const value = parseJsonAttachmentText(text);
      const type = jsonAttachmentKind(value);
      const model = type === "timing" ? importTimingJson(value, name, text.length)
        : parseGolden(typeof value === "string" ? null : value);
      return {kind:type, model};
    }
    case "cell-config": {
      const value = parseJsonAttachmentText(text);
      if (typeof value === "string") throw new TypeError("Cell Config must be an object");
      return parseCellConfig(value);
    }
    case "aig": return {name, size:text.length, identity:createSourceIdentity(name, text), parsed:importAigSource(text, {name})};
    case "level": {
      const file = {name, text};
      const parsed = isAigCiLevelText(text) ? {format:"ci", rows:[...readAigCiLevelRows(file)]}
        : {format:"level", rows:[...readAigLevelRows(file)]};
      return {name, size:text.length, identity:createSourceIdentity(name, text), parsed};
    }
    default: throw new Error("Unknown input kind");
  }
}
