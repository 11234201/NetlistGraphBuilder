import assert from 'node:assert/strict';
import test from 'node:test';
import Elk from '../../vendor/elkjs-0.11.1/lib/elk.bundled.js';
import { createMeasuredLayoutGraph } from '../../src/contracts/measured_graph.js';
import { measureNetlistGraph } from '../../src/domains/netlist/measure_graph.js';
import { materializeMeasuredGraph } from '../../src/layout/measured_geometry.js';
import { measureLegacyLayoutGraph } from '../../src/layout/legacy_measurement.js';
import { MeasuredAnchorLayoutProvider } from '../../src/layout/measured_anchor_layout.js';
import { MeasuredElkLayoutProvider } from '../../src/layout/measured_elk_layout.js';
import { createCanonicalGraph } from '../../src/layout/anchor_layered/ir.js';
import { getNodeSeparation } from '../../src/layout/anchor_layered/node_separation.js';
import { verticalSpacing } from '../../src/layout/anchor_layered/bk_alignment.js';
import { validateP4 } from '../../src/layout/anchor_layered/validate_p4.js';
import { serializeWorkerError, restoreWorkerError } from '../../src/foundation/worker_error.js';
import { createWorkspaceRenderController } from '../../src/app/workspace_render_controller.js';
import { createAppState } from '../../src/app/appState.js';
import { DEFAULT_LAYOUT_POLICY, normalizeLayoutPolicy } from '../../src/layout/layoutPolicy.js';
import { createProcessLog } from '../../src/app/processLog.js';
import { layoutProductGraph } from '../../tools/layout_product_graph.mjs';
import { parseVerilog } from '../../src/parser/verilogParser.js';
import { buildModuleWorkspace } from '../../src/app/moduleWorkspace.js';

function boundaryGraph(count, kind = 'input') {
  const ports = Array.from({ length: count }, (_,i) => ({ id: `p${i}`, kind, label: `p${i}` }));
  return { nodes: [...ports, { id: 'gate', kind: 'cell', label: 'gate', portDescriptors: ports.map(node => ({
    pin: node.id, direction: kind, side: kind === 'input' ? 'left' : 'right'
  })) }], edges: ports.map(node => ({ id: `e${node.id}`, net: node.id,
    source: kind === 'input' ? node.id : 'gate', sourcePin: node.id,
    target: kind === 'input' ? 'gate' : node.id, targetPin: node.id })) };
}

function assertSourceClearance(graph, defaultGap = 48) {
  const nodes = graph.nodes.filter(node => node.id !== 'gate').sort((a,b) => a.y-b.y);
  for (let i=1;i<nodes.length;i++) {
    const above=nodes[i-1], below=nodes[i];
    assert.ok(below.y-above.y-above.height >= getNodeSeparation(above,below,defaultGap)-1e-7,
      `${above.id}/${below.id} must retain both nodes' clearance`);
  }
}

function geometry(graph) {
  const sorted = values => [...values].sort((a,b) => a.id.localeCompare(b.id));
  return { nodes: sorted(graph.nodes).map(({id,x,y,width,height}) => ({id,x,y,width,height})),
    edges: sorted(graph.edges).map(({id,points,routeStatus}) => ({id,points,routeStatus})) };
}

test('netlist boundaries own compact metadata while dimensions and legacy measurement remain unchanged', () => {
  const graph=boundaryGraph(2), before=structuredClone(graph);
  for(const kind of ['input','output','focus-input','focus-output']) {
    graph.nodes[0].kind=kind;
    const result=measureNetlistGraph(graph,{cellSpacing:12,nodeSizes:new Map([['p0',{width:160,height:64}]])});
    assert.deepEqual(result.measurements.nodes.get('p0').nodeSpacing,{vertical:12});
    assert.equal(result.measurements.nodes.get('p0').height,64);
    assert.equal(result.measurements.nodes.get('gate').nodeSpacing,undefined);
    assert.ok(Object.isFrozen(result.measurements.nodes.get('p0').nodeSpacing));
  }
  graph.nodes[0].kind=before.nodes[0].kind;
  assert.deepEqual(graph,before);
  for(const spacing of [undefined,-100,Infinity,320]) {
    const result=measureNetlistGraph(graph,{cellSpacing:spacing});
    assert.ok(result.measurements.nodes.get('p0').nodeSpacing.vertical>=4);
  }
  assert.equal(measureLegacyLayoutGraph(graph).measurements.nodes.get('p0').nodeSpacing,undefined);
  assert.deepEqual(materializeMeasuredGraph(measureNetlistGraph(graph)).nodes.map(node=>[node.width,node.height]),
    materializeMeasuredGraph(measureLegacyLayoutGraph(graph)).nodes.map(node=>[node.width,node.height]));
});

test('neutral spacing contract snapshots metadata and rejects invalid geometry before layout', () => {
  const diagram={nodes:[{id:'n'}],edges:[]}, spacing={vertical:12};
  const nodes=new Map([['n',{width:40,height:28,ports:[],nodeSpacing:spacing}]]);
  const result=createMeasuredLayoutGraph(diagram,{nodes}); spacing.vertical=200;
  assert.deepEqual(materializeMeasuredGraph(result).nodes[0].nodeSpacing,{vertical:12});
  const untrusted={nodes:[{id:'n',nodeSpacing:{vertical:0}}],edges:[]};
  const missing=new Map([['n',{width:40,height:28,ports:[]}]]);
  assert.equal(materializeMeasuredGraph(createMeasuredLayoutGraph(untrusted,{nodes:missing})).nodes[0].nodeSpacing,undefined);
  for(const value of [NaN,Infinity,-1,'8',null]) {
    nodes.get('n').nodeSpacing={vertical:value};
    assert.throws(()=>createMeasuredLayoutGraph(diagram,{nodes}),error=>error.code==='invalid-node-spacing'
      &&error.diagnostic.phase==='measure'&&error.diagnostic.entityIds[0]==='n');
  }
  for(const value of [NaN,-1,Infinity]) assert.throws(()=>createCanonicalGraph({nodes:[{
    id:'n',width:40,height:28,ports:[],nodeSpacing:{vertical:value}}],edges:[]}),
    error=>error.code==='invalid-node-spacing'&&error.diagnostic.entityIds[0]==='n');
});

test('pair clearance is symmetric and compact neighbors never weaken ordinary or dummy protection', () => {
  const a={kind:'normal',nodeSpacing:{vertical:8}}, b={kind:'normal',nodeSpacing:{vertical:12}}, normal={kind:'normal'};
  const options={nodeNodeSpacing:48,edgeNodeSpacing:10,edgeEdgeSpacing:6};
  assert.equal(verticalSpacing(a,b,options),12);
  assert.equal(verticalSpacing(b,a,options),12);
  assert.equal(verticalSpacing(a,normal,options),48);
  assert.equal(verticalSpacing(normal,a,options),48);
  assert.equal(verticalSpacing(a,{kind:'long_edge'},options),10);
  assert.equal(verticalSpacing({kind:'long_edge'},{kind:'long_edge'},options),6);
});

test('product regression helper uses measured entry and leaves explicit legacy providers untouched',async()=>{
  const graph=boundaryGraph(2),provider=new MeasuredAnchorLayoutProvider();
  assert.deepEqual(geometry(await layoutProductGraph(provider,graph)),
    geometry(await provider.layoutMeasured(measureNetlistGraph(graph))));
  const options={strictRouting:true};
  const legacy={layout(input,settings){assert.equal(input,graph);assert.equal(settings,options);return 'legacy';}};
  assert.equal(layoutProductGraph(legacy,graph,options),'legacy');
});

for(const providerName of ['anchor','elk']) {
  const provider=providerName==='anchor'?new MeasuredAnchorLayoutProvider():new MeasuredElkLayoutProvider({elkFactory:()=>new Elk()});
  test(`${providerName} compact and ordinary clearances share the owning spacing normalization`,async()=>{
    const graph=boundaryGraph(4);
    Object.assign(graph.nodes[1],{kind:'cell',portDescriptors:[{pin:'p1',direction:'output',side:'right'}]});
    for(const raw of [undefined,'12',-12,0,null,Infinity,400]) {
      const layoutPolicy={spacing:{cellSpacing:raw}};
      const expected=normalizeLayoutPolicy(layoutPolicy).spacing.cellSpacing;
      const measured=measureNetlistGraph(graph,{cellSpacing:raw});
      const actual=await layoutProductGraph(provider,graph,{layoutPolicy});
      const normalized=await provider.layoutMeasured(measured,{layoutPolicy:{spacing:{cellSpacing:expected}}});
      assert.deepEqual(geometry(actual),geometry(normalized),`raw cellSpacing ${String(raw)}`);
      assertSourceClearance(actual,40+expected);
      assert.equal(actual.validationMetrics.total,0);
    }
    const measured=measureNetlistGraph(graph);
    assert.deepEqual(geometry(await provider.layoutMeasured(measured,{layoutPolicy:null})),
      geometry(await provider.layoutMeasured(measured)));
    if(providerName==='anchor') {
      await assert.rejects(provider.layoutMeasured(measureNetlistGraph(graph),{
        nativeLayered:{policy:{nodeNodeSpacing:-1}}
      }),error=>error.code==='invalid-policy'&&error.diagnostic.phase==='p0');
    }
  });
  for(const count of [2,8,32]) for(const pitch of [18,36,72]) for(const kind of ['input','output']) {
    test(`${providerName} ${count} ${kind} boundaries retain real dimensions at pitch ${pitch}`,async()=>{
      const graph=boundaryGraph(count,kind), before=structuredClone(graph);
      const measured=measureNetlistGraph(graph,{cellPinPitch:pitch});
      const result=await provider.layoutMeasured(measured);
      assert.equal(result.validationMetrics.total,0);
      assert.deepEqual(graph,before);
      assertSourceClearance(result);
      assert.ok(result.nodes.filter(node=>node.id!=='gate').every(node=>node.height===(kind==='input'?28:36)));
      if(pitch >= (kind==='input'?28:36)+8) {
        assert.ok(result.edges.every(edge=>edge.points.every(point=>Math.abs(point.y-edge.points[0].y)<1e-7)));
      }
    });
  }
  test(`${providerName} mixed compact/ordinary sources retain ordinary clearance and explicit dimensions`,async()=>{
    const graph=boundaryGraph(4);
    Object.assign(graph.nodes[1],{kind:'cell',portDescriptors:[{pin:'p1',direction:'output',side:'right'}]});
    graph.nodes[0].label='hierarchical/very_long_input_display_name';
    graph.nodes[0].timing={metrics:{at:1.25,slack:-2}};
    const measured=measureNetlistGraph(graph,{nodeSizes:new Map([['p2',{width:150,height:54}]])});
    const result=await provider.layoutMeasured(measured);
    assert.equal(result.validationMetrics.total,0);
    assertSourceClearance(result);
    assert.equal(result.nodes.find(node=>node.id==='p2').height,54);
    assert.equal(result.nodes.find(node=>node.id==='p1').nodeSpacing,undefined);
  });
  test(`${providerName} shared boundary sources and vertical pins retain complete physical routes`,async()=>{
    const graph=boundaryGraph(4);
    graph.edges[3]={...graph.edges[0],id:'shared',targetPin:'p3'};
    graph.nodes.at(-1).portDescriptors[1].side='top';
    graph.nodes.at(-1).portDescriptors[2].side='bottom';
    const before=structuredClone(graph);
    const result=await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.equal(result.validationMetrics.total,0);
    assert.equal(result.edges.length,4);
    assert.deepEqual(graph,before);
  });
}

test('workspace measurement and Anchor ordering are invariant to Verilog statement order',async()=>{
  const bodies=[
    'input a,b,c,d; output y; wire n0,n1; AND2X1 x(.A(a),.B(b),.Y(n0)); AND2X1 z(.A(c),.B(d),.Y(n1)); AND2X1 q(.A(n0),.B(n1),.Y(y));',
    'wire n1,n0; output y; input d,c,b,a; AND2X1 q(.A(n0),.B(n1),.Y(y)); AND2X1 z(.A(c),.B(d),.Y(n1)); AND2X1 x(.A(a),.B(b),.Y(n0));'
  ];
  const results=[];
  for(const body of bodies) results.push(await buildModuleWorkspace({
    module:parseVerilog(`module ordered(a,b,c,d,y); ${body} endmodule`).modules[0],
    layoutProvider:new MeasuredAnchorLayoutProvider(),useFanoutHubs:false
  }));
  // Extraction IDs retain statement provenance; compare routes by physical
  // connectivity, not the statement ordinal embedded in the logical edge ID.
  const canonical = graph => geometry({...graph,edges:graph.edges.map(edge=>({...edge,
    id:JSON.stringify([edge.source,edge.sourcePin,edge.target,edge.targetPin,edge.net])}))});
  assert.deepEqual(canonical(results[0].graph),canonical(results[1].graph));
});

test('Anchor spacing survives all BK candidates, class separation, input permutation and source snapshotting',async()=>{
  const graph=boundaryGraph(8), phases=[];
  const provider=new MeasuredAnchorLayoutProvider();
  const result=await provider.layoutMeasured(measureNetlistGraph(graph),{nativeLayered:{onPhase:value=>phases.push(value)}});
  const baselinePhases=[];
  await provider.layoutMeasured(measureLegacyLayoutGraph(graph),{nativeLayered:{onPhase:value=>baselinePhases.push(value)}});
  assert.deepEqual(phases.filter(value=>value.phase==='p3').map(value=>value.layers),
    baselinePhases.filter(value=>value.phase==='p3').map(value=>value.layers), 'clearance alone must not perturb the P3 seed');
  const placements=phases.filter(value=>value.phase==='p4');
  assert.ok(placements.length);
  for(const phase of placements) {
    assert.equal(validateP4(phase),phase);
    assert.equal(phase.phaseData.candidates.length,4);
    for(const candidate of phase.phaseData.candidates.filter(value=>value.feasible)) {
      const positions=new Map(candidate.nodeY);
      validateP4({...phase,nodes:phase.nodes.map(node=>({...node,y:positions.get(node.id)}))});
    }
    const broken=structuredClone(phase), layer=broken.layers.find(layer=>layer.nodeIds.length>1);
    const above=broken.nodes.find(node=>node.id===layer.nodeIds[0]), below=broken.nodes.find(node=>node.id===layer.nodeIds[1]);
    below.y=above.y+above.height+7;
    assert.throws(()=>validateP4(broken),/spacing-order-violation/);
  }
  const permuted=await provider.layoutMeasured(measureNetlistGraph({...graph,nodes:graph.nodes.toReversed(),edges:graph.edges.toReversed()}));
  assert.deepEqual(geometry(permuted),geometry(result));
});

test('invalid spacing keeps its diagnostic through Worker transport and the scoped Process Log owner',()=>{
  let original;
  try {createCanonicalGraph({nodes:[{id:'bad',width:40,height:28,ports:[],nodeSpacing:{vertical:-1}}],edges:[]});}
  catch(error){original=error;}
  const failure=restoreWorkerError(serializeWorkerError(original));
  const state=createAppState(DEFAULT_LAYOUT_POLICY); state.compare.active=true;
  state.compare.leftModuleName='left'; state.compare.rightModuleName='right';
  const oldGraphs=state.compare.graphs, log=createProcessLog();
  const controller=createWorkspaceRenderController({state,elements:{layoutProviderSelect:{}},services:{
    logProcess:(level,phase,message,details)=>log.append({level,phase,message,details}),setStatus(){},renderCompareGraphs(){}
  }});
  controller.handleLayoutFailure(failure,{requestId:44});
  const entries=log.entries({level:'error'}); assert.equal(entries.length,1);
  const details=entries[0].details;
  assert.equal(details.operation,'layout.provider'); assert.equal(details.code,'layout.provider-failed');
  assert.equal(details.provider,'native-layered'); assert.equal(details.view,'compare');
  assert.equal(details.leftModule,'left'); assert.equal(details.requestId,44);
  assert.equal(details.error.code,'invalid-node-spacing'); assert.equal(details.error.stack,original.stack);
  assert.deepEqual(details.error.diagnostic.entityIds,['bad']);
  assert.deepEqual(JSON.parse(log.toJsonLines({level:'error'})).details,details);
  assert.equal(state.compare.graphs,oldGraphs);
  controller.handleLayoutFailure(Object.assign(new Error('cancelled'),{name:'AbortError'}));
  assert.equal(log.entries({level:'error'}).length,1);
});
