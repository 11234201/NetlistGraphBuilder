// Per-boundary scratch only. Endpoint ordinals index an actual JS array, so
// Uint32 suffices for them. Arc counts and offsets remain ordinary Numbers.
// Allocate on demand, without reserving the quadratic space of possible pairs
// or copying earlier blocks when the boundary turns out to be dense.
const ARCS_PER_BLOCK = 4096;

export class RoutingArcs {
  constructor(active) {
    this.ids = active.map(segment => segment.id);
    this.capacity = Math.max(1, Math.min(ARCS_PER_BLOCK, active.length));
    this.blocks = [];
    this.length = 0;
  }

  append(source, target, type, weight) {
    const offset = this.length % this.capacity;
    if (offset === 0) this.blocks.push({
      source: new Uint32Array(this.capacity),
      target: new Uint32Array(this.capacity),
      weight: new Float64Array(this.capacity),
      critical: new Uint8Array(this.capacity)
    });
    const block = this.blocks[this.blocks.length - 1];
    block.source[offset] = source;
    block.target[offset] = target;
    block.weight[offset] = weight;
    block.critical[offset] = type === 'CRITICAL' ? 1 : 0;
    this.length++;
  }

  // The caller can bind ordinals to its own node table once. The numeric
  // handle preserves parallel arcs and their exact order in both adjacencies.
  visit(nodes, visitArc) {
    let start = 0;
    for (const block of this.blocks) {
      const count = Math.min(this.capacity, this.length - start);
      for (let i = 0; i < count; i++) {
        visitArc(nodes[block.source[i]], nodes[block.target[i]],
          block.critical[i] ? 'CRITICAL' : 'REGULAR', block.weight[i], start + i);
      }
      start += count;
    }
  }

  visitAdjacent(nodes, handles, outgoing, visitNeighbor) {
    for (const handle of handles) {
      const block = this.blocks[Math.floor(handle / this.capacity)];
      const i = handle % this.capacity;
      const peer = outgoing ? block.target[i] : block.source[i];
      visitNeighbor(nodes[peer], block.critical[i] === 1, block.weight[i]);
    }
  }

  // Only an actual critical cycle needs the mutable object identities used by
  // the splitter's incident sets. Transfer ownership one block at a time.
  takeRecords() {
    const records = [];
    for (let index = 0; index < this.blocks.length; index++) {
      const block = this.blocks[index];
      const count = Math.min(this.capacity, this.length - records.length);
      for (let i = 0; i < count; i++) {
        records.push({ source: this.ids[block.source[i]], target: this.ids[block.target[i]],
          type: block.critical[i] ? 'CRITICAL' : 'REGULAR', weight: block.weight[i] });
      }
      this.blocks[index] = null;
    }
    this.blocks.length = this.length = 0;
    return records;
  }
}
