export function logDesignDiagnostics(log, design, fileName, fileCount, compareSide, append) {
  // Provider documents also expose module entries in their design-wide list.
  // Deduplicate shared records only. Separate modules can carry identical text.
  const seen = new Set(), problems = [], notes = [];
  function collect(items, sourceFile, moduleName) {
    for (const entry of items || []) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      const sample = entry.severity === "info" ? notes : problems;
      if (sample.length < 8) {
        sample.push({ code: entry.code, moduleName: entry.moduleName || moduleName, severity: entry.severity,
          line: entry.line, column: entry.column, fileName: entry.fileName || entry.sourceFile || sourceFile });
      }
    }
  }
  for (const module of design.modules) collect(module.diagnostics, module.sourceFile || fileName, module.name);
  collect(design.diagnostics, fileName);
  const hasProblems = problems.length > 0;
  log(hasProblems ? "warning" : "info", "parse", "Parsed " + design.modules.length + " module(s)", {
    operation: append ? "import.merge-netlist" : "import.netlist",
    code: hasProblems ? "netlist.parsed-with-warnings" : "netlist.parsed",
    fileName, fileCount, compareSide, append, diagnosticCount: seen.size, diagnosticExamples: problems.concat(notes).slice(0, 8)
  });
}
