export const LIBERTY_LIMITS = Object.freeze({
  maxBytes: 64 * 1024 * 1024,
  maxSourceBytes: 16 * 1024 ** 3,
  maxToken: 1024 * 1024,
  maxDepth: 256,
  maxCells: 100000,
  maxPinsPerCell: 65536,
  maxDiagnostics: 1000,
  sliceCharacters: 65536
});
