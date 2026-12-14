import { PhaseError, checkCancelled, freezeRecord } from './protocol.js';
import { validateProperGraph } from './validate_proper.js';
import { buildNeighborhood, createPlacementAligner, verticalSpacing } from './bk_alignment.js';
import { compactBlocks } from './bk_compaction.js';
import { validateP4 } from './validate_p4.js';

export function placeNodes(input, { signal, observe = true } = {}) {
  validateProperGraph(input);
  const context = buildNeighborhood(input, { observe }), candidates = [];
  let selected = null;
  const alignBlocks = createPlacementAligner();
  const retainCandidates = observe || !input.options.favorStraightEdges;
  for (const horizontal of ['RIGHT', 'LEFT']) for (const vertical of ['DOWN', 'UP']) {
    checkCancelled(signal);
    const candidate = compactBlocks(context, alignBlocks(context, horizontal, vertical));
    if (retainCandidates) candidates.push(candidate);
    if (candidate.feasible && (!selected || candidate.size < selected.size)) {
      selected = retainCandidates ? candidate : { horizontal, vertical, size: candidate.size, nodeY: candidate.nodeY };
    }
  }
  if (!selected) throw new PhaseError('p4', 'no-feasible-bk-candidate');
  if (!input.options.favorStraightEdges && input.nodes.length) {
    const bounds = candidates.map(({ nodeY }) => {
      let minimum = Infinity, maximum = -Infinity;
      for (const node of input.nodes) {
        const y = nodeY.get(node.id);
        minimum = Math.min(minimum, y);
        maximum = Math.max(maximum, y + node.height);
      }
      return { minimum, maximum };
    });
    const reference = bounds[candidates.indexOf(selected)];
    const nodeY = new Map(input.nodes.map((node) => {
      const positions = candidates.map((candidate, index) => candidate.nodeY.get(node.id)
        + (candidate.vertical === 'DOWN' ? reference.minimum - bounds[index].minimum : reference.maximum - bounds[index].maximum))
        .sort((a,b) => a-b);
      return [node.id, (positions[1] + positions[2]) / 2];
    }));
    const feasible = input.layers.every((layer) => layer.nodeIds.every((id, index) => {
      if (!index) return true;
      const above = context.nodes.get(layer.nodeIds[index-1]), below = context.nodes.get(id);
      return nodeY.get(id) - below.margins.top >= nodeY.get(above.id) + above.height + above.margins.bottom
        + verticalSpacing(above, below, input.options) - 1e-8;
    }));
    if (feasible) selected = { ...selected, nodeY, horizontal: 'BALANCED', vertical: 'BALANCED' };
  }
  const evidence = (candidate) => ({ direction: `${candidate.horizontal}${candidate.vertical}`, feasible: candidate.feasible,
    size: candidate.size, root: [...candidate.root], align: [...candidate.align], innerShift: [...candidate.innerShift],
    blockSize: [...candidate.blockSize], sink: [...candidate.sink], shift: [...candidate.shift],
    y: [...candidate.root].map(([id, rootId]) => [id, candidate.y.get(rootId)]),
    nodeY: [...candidate.nodeY], classEdges: candidate.classEdges, classShifts: [...candidate.classShifts] });
  const result = { ...input, phase: 'p4', nodes: input.nodes.map((node) => ({ ...node, y: selected.nodeY.get(node.id) })),
    phaseData: { markedEdges: [...context.marked], selected: `${selected.horizontal}${selected.vertical}`,
      candidates: observe ? candidates.map(evidence) : [] } };
  validateP4(result);
  return freezeRecord(result);
}
