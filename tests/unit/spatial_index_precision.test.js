import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createNodeSpatialIndex, RouteSegmentIndex, SpatialHashIndex } from "../../src/layout/spatialIndex.js";

const box = (x, y) => ({ left: x, right: x + 40, top: y, bottom: y + 20 });
const line = (x, y) => ({ netGroupKey: "valid", start: { x, y }, end: { x: x + 40, y } });

test("layout spatial indexes retain signed near and far coordinates", () => {
  for (const shift of [-1e6, 0, 1e6]) {
    const node = { id: "node", x: shift + 20, y: shift - 40, width: 40, height: 20 };
    const nodes = createNodeSpatialIndex([node]);
    assert.deepEqual(nodes.query(box(node.x, node.y)), [node]);
    assert.deepEqual(nodes.queryVerticalSegment({ start: { x: node.x + 10, y: node.y - 20 }, end: { x: node.x + 10, y: node.y + 40 } }), [node]);
    assert.ok(nodes.buckets.size <= 2, "Absolute distance from origin does not expand sparse storage");
    const segment = line(shift + 20, shift - 40), routes = new RouteSegmentIndex([segment]);
    assert.deepEqual(routes.queryHorizontalSegment(segment), [segment]);
    assert.deepEqual(routes.queryHorizontalForeignSegment(segment, 0, "foreign"), [segment]);
  }
});

test("very large safe-key queries keep their occupied-bucket fallback", () => {
  const hash = new SpatialHashIndex(), first = { id: "left" }, second = { id: "right" };
  hash.insert(first, box(-1e6, -1e6)); hash.insert(second, box(1e6, 1e6));
  const huge = { left: -1e18, right: 1e18, top: -1e18, bottom: 1e18 };
  // Both endpoint bucket keys are safe integers while their distance is beyond
  // MAX_SAFE_INTEGER. Do not reject or enumerate that empty numerical span.
  let gets = 0;
  const get = hash.buckets.get.bind(hash.buckets);
  hash.buckets.get = key => { gets++; return get(key); };
  assert.deepEqual(hash.query(huge), [first, second]);
  assert.ok(gets <= 4, "Broad lookup visits occupied buckets rather than the coordinate span");
  const segments = [line(-1e6, -1e6), line(1e6, 1e6)], index = new RouteSegmentIndex(segments);
  assert.deepEqual(index.queryBox(huge), segments);
  assert.equal(index.countForeignBox(huge, "foreign", () => true, 1), 1);
});

test("multi-bucket queries preserve first-hit order across dense and sparse signed rows", () => {
  const index = new SpatialHashIndex(64);
  const top = { id: "top" }, bottom = { id: "bottom" }, shared = { id: "shared" }, right = { id: "right" };
  index.insert(right, box(80, 10));
  index.insert(bottom, box(-60, 80));
  index.insert(top, box(-60, -60));
  index.insert(shared, { left: -60, right: 80, top: -60, bottom: 90 });
  index.insert(shared, box(-60, 0));
  const local = { left: 80, right: -60, top: 90, bottom: -60 };
  assert.deepEqual(index.query(local), [top, shared, bottom, right]);
  // The occupied-row fallback follows insertion order, while small spans
  // enumerate in numeric order. A returned array never owns bucket storage.
  const tall = { ...local, top: -1e16, bottom: 1e16 };
  const result = index.query(tall);
  assert.deepEqual(result, [bottom, shared, top, right]);
  result.length = 0;
  assert.deepEqual(index.query(tall), [bottom, shared, top, right]);
  assert.deepEqual(index.query({ ...tall, left: -1e16, right: 1e16 }), [right, shared, bottom, top]);
});

test("malformed index coordinates fail canonically before JavaScript numeric coercion", () => {
  const isFailure = error => error instanceof RangeError && error.code === "geometry.spatial-index-invalid" &&
    error.diagnostic.field === "bucket-range" && error.diagnostic.reason === "invalid-index-box-or-cell-size" &&
    /spatialIndex\.js/.test(error.stack);
  for (const value of [Symbol("coordinate"), null, undefined, "0", "NaN", "", true, 1n, {}]) {
    for (const side of ["left", "right", "top", "bottom"]) {
      const bounds = { ...box(0, 0), [side]: value };
      assert.throws(() => new SpatialHashIndex().insert({}, bounds), isFailure);
      assert.throws(() => new SpatialHashIndex().query(bounds), isFailure);
      const routes = new RouteSegmentIndex([line(0, 0)]);
      assert.throws(() => routes.queryBox(bounds), isFailure);
      assert.throws(() => routes.countBox(bounds, () => true, 1), isFailure);
      assert.throws(() => routes.countForeignBox(bounds, "foreign", () => true, 1), isFailure);
    }
    const invalid = { ...line(0, 0), start: { x: value, y: 0 } };
    const valid = line(0, 0), routes = new RouteSegmentIndex([valid]);
    assert.throws(() => routes.pushUnique(invalid), isFailure);
    assert.throws(() => routes.queryHorizontalSegment(invalid), isFailure);
    assert.throws(() => routes.replaceOwner("valid", [line(400, 0), invalid]), isFailure);
    assert.deepEqual(routes.items, [valid]);
    assert.throws(() => createNodeSpatialIndex([{ id: "malformed", x: value, y: 0, width: 40, height: 20 }]), isFailure);
  }
});

// A synchronous infinite-loop regression must fail this test without hanging
// the whole unit worker. The child has a bounded wall-clock lifetime.
async function inBoundedWorker(source, urls) {
  const worker = new Worker(source, { eval: true, workerData: urls });
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve, reject) => {
        worker.once("message", resolve); worker.once("error", reject);
        worker.once("exit", code => { if (code !== 0) reject(new Error(`Precision worker exited ${code}`)); });
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Spatial index operation did not terminate within 5 seconds")), 5000); })
    ]);
  } finally { clearTimeout(timer); await worker.terminate(); }
}

test("unusable and overflowing bucket precision fails before enumeration or owner replacement", async () => {
  const rows = await inBoundedWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { SpatialHashIndex, createNodeSpatialIndex, RouteSegmentIndex } = await import(workerData.layout);
      const results = [];
      const segment = (x,y) => ({netGroupKey:'owner',start:{x,y},end:{x:x+40,y}});
      const box = (x,y) => ({left:x,right:x+40,top:y,bottom:y+20});
      const valid = segment(0,0);
      for (const value of [1e20,-1e20,Infinity,NaN]) {
        const index = new RouteSegmentIndex([valid]);
        const queries = [
          ['hash insert',() => new SpatialHashIndex().insert({},box(value,0))],
          ['hash query',() => new SpatialHashIndex().query(box(0,value))],
          ['node insert',() => createNodeSpatialIndex([{id:'unsafe',x:value,y:0,width:40,height:20}])],
          ['node query',() => createNodeSpatialIndex([]).queryHorizontalSegment(segment(value,0))],
          ['route insert',() => index.push(segment(value,0))],
          ['route unique',() => index.pushUnique(segment(0,value))],
          ['route unique batch',() => index.pushUnique(segment(400,0),segment(0,value))],
          ['route vertical query',() => index.queryVerticalSegment(segment(value,0))],
          ['route horizontal query',() => index.queryHorizontalSegment(segment(value,0))],
          ['route foreign query',() => index.queryHorizontalForeignSegment(segment(value,0),0,'other')],
          ['route box count',() => index.countBox(box(value,0),()=>true,1)],
          ['route foreign count',() => index.countForeignBox(box(value,0),'other',()=>true,1)],
          ['route directional count',() => index.countHorizontalSegment(segment(value,0),0,()=>true,1)],
          ['owner replacement',() => index.replaceOwner('owner',[segment(value,0)])],
          ['owner replacement batch',() => index.replaceOwner('owner',[segment(400,0),segment(0,value)])],
          ['rebuild',() => index.rebuild([segment(0,value)])],
          ['rebuild batch',() => index.rebuild([segment(400,0),segment(0,value)])]
        ];
        for (const [operation, run] of queries) {
          try { run(); results.push({operation,failed:false}); }
          catch(error) { results.push({operation,failed:true,name:error.name,code:error.code,diagnostic:error.diagnostic,stack:error.stack}); }
          if (index.length !== 1 || index.items[0] !== valid) throw new Error('Rejected operation lost valid owner geometry: '+operation);
        }
      }
      for (const run of [
        () => new SpatialHashIndex().query({left:0,right:Number.MAX_VALUE*2,top:0,bottom:1}),
        () => new RouteSegmentIndex([valid]).queryHorizontalSegment(valid,Number.MAX_VALUE)
      ]) {
        try { run(); results.push({operation:'overflow',failed:false}); }
        catch(error) { results.push({operation:'overflow',failed:true,name:error.name,code:error.code,diagnostic:error.diagnostic,stack:error.stack}); }
      }
      parentPort.postMessage(results); parentPort.close();
    })().catch(error => { throw error; });
  `, { layout: new URL("../../src/layout/spatialIndex.js", import.meta.url).href });
  assert.equal(rows.length, 70);
  for (const row of rows) {
    assert.equal(row.failed, true, row.operation);
    assert.equal(row.name, "RangeError", row.operation);
    assert.equal(row.code, "geometry.spatial-index-invalid", row.operation);
    assert.equal(row.diagnostic.field, "bucket-range");
    assert.ok(["unsafe-bucket-coordinate", "bucket-span-overflow", "invalid-index-box-or-cell-size"].includes(row.diagnostic.reason));
    assert.match(row.stack, /spatialIndex\.js/);
    assert.ok(JSON.stringify(row.diagnostic).length < 160, "Diagnostics are bounded and contain no graph snapshot");
  }
});

test("the adaptive render index already terminates for large finite coordinates", async () => {
  const rows = await inBoundedWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { createSceneSpatialIndex } = await import(workerData.render);
      const rows = [];
      for (const x of [1e6,-1e6,1e20,-1e20]) {
        const scene={nodes:[{id:'node',x,y:0,width:40,height:20,ports:[],busTaps:[]}],wireItems:[]};
        const index=createSceneSpatialIndex(scene);
        rows.push({x,hit:index.hitTestPoint(x,10)?.nodeId,visible:index.queryViewport({x,y:0,width:40,height:20}).nodeIndexes});
      }
      parentPort.postMessage(rows); parentPort.close();
    })().catch(error => { throw error; });
  `, { render: new URL("../../src/render/scene_spatial_index.js", import.meta.url).href });
  assert.equal(rows.length, 4);
  for (const row of rows) { assert.equal(row.hit, "node"); assert.deepEqual(row.visible, [0]); }
});
