// Shared by source readers, input classification and the AIG domain.
export const AIG_IMPORT_LIMITS = Object.freeze({ sourceCharacters: 16 * 1024 * 1024, objects: 100000, tokens: 2000000, nesting: 64, normalizationWork: 8000000 });

// Only recognize the container. An ordinary timing point named "aig" can
// have numeric columns too, so require a plausible header and body together.
export function isAigerSource(text, name) {
  if (/\.a[ai]g$/i.test(name || "")) return true;
  if (typeof text !== "string") return false;
  const header = /^\s*(aag|aig)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)(?:[ \t]+\d+){0,4}[ \t]*(?:\r?\n|$)/.exec(text);
  if (!header) return false;
  const [, format, max, inputs, latches, outputs, ands] = header;
  if (+max < +inputs + +latches + +ands) return false;
  if (format === "aig" && +max !== +inputs + +latches + +ands) return false;
  const literalRows = +latches + +outputs + (format === "aag" ? +inputs + +ands : 0);
  return literalRows ? /[0-9]/.test(text[header[0].length]) : header[0].length < text.length;
}
