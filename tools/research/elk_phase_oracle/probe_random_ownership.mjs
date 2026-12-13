import {compileProviderAdapter} from './compile_provider_adapter.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const url=source=>`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
export async function randomModuleUrl({sourceRng=false,graphModel=false}={}){
  const location=new URL('../../../src/layout/anchor_layered/p3_ordering.js',import.meta.url);
  let source=await readFile(location,'utf8');
  const replace=(before,after)=>{assert.equal(source.split(before).length,2,'missing/ambiguous P3 anchor');source=source.replace(before,after);};
  source=`import {createSourceRandom} from '${new URL('./source_random.mjs',import.meta.url).href}';\n`+source;
  if(sourceRng){
    const start=source.indexOf('function randomStream('),end=source.indexOf('\n}',start)+2;
    assert.ok(start>=0&&end>start);
    source=source.slice(0,start)+'function randomStream(digest,seed){return createSourceRandom(seed);}\n'+source.slice(end);
    replace('let forward = random() < 0.5;','let forward = random.boolean();');
    // Only first-layer initialization uses NextDouble. The shared sweep
    // receives the callable NextFloat stream for perturbations and gaps.
    replace('values[slot] = random();','values[slot] = random.double();');
    replace('perturbationKey: `${orderingDigest ?? input.inputDigest}:${input.options.randomSeed}`','perturbationKey: random.researchKey');
  }
  if(graphModel){
    replace('  const constraints = input.orderConstraints ?? [];',
      '  const graphOwnedModel = createSourceRandom(input.options.randomSeed).model;\n  const constraints = input.orderConstraints ?? [];');
    replace("const model = attempt % 2 ? 'layer_total' : 'node_relative';",'const model = graphOwnedModel;');
  }
  source=source.replace(/from '(\.\/[^']+)'/g,(_,relative)=>`from '${new URL(relative,location).href}'`);
  return url(source);
}
export async function compileRandomProbe(options){return (await import(await randomModuleUrl(options))).orderLayers;}
export async function compileRandomProvider(options){
  const location=new URL('../../../src/layout/anchor_layered/index.js',import.meta.url);
  let index=await readFile(location,'utf8');
  const anchor="import { orderLayers } from './p3_ordering.js';";assert.equal(index.split(anchor).length,2);
  index=index.replace(anchor,`import { orderLayers } from '${await randomModuleUrl(options)}';`)
    .replace(/from '(\.\/[^']+)'/g,(_,relative)=>`from '${new URL(relative,location).href}'`);
  return compileProviderAdapter(url(index));
}
