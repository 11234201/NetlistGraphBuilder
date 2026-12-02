import assert from "node:assert/strict";
import test from "node:test";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createAigCollectionStorage } from "../../src/persistence/aig_collection_storage.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";

test("CI metadata restores from each graph's source attachment and replacement clears the prior schema", async () => {
  const saved = new Map();
  const storage = createAigCollectionStorage(() => ({
    getItem:key=>saved.get(key) ?? null,
    setItem:(key,value)=>saved.set(key,value),
    removeItem:key=>saved.delete(key)
  }));
  const requests = createImportRequests();
  let document;
  const parse = source=>importAigSource(source.text,{name:source.name,levelFile:source.levelFile});
  const collection = createAigCollection({
    validate:source=>parse(source).format,
    render(){},
    activate(source,view) {
      document=parse(source);
      collection.commit(source,view?.graphId);
    }
  });
  const text=".model mixed\n.inputs n10 node_30 clk 42\n.outputs n10 node_30 clk 42\n.end";
  const first={name:"same.blif",text,levelFile:{name:"first.csv",text:'ci,score,newCiLv,remark\nnode_30,1.20,5,"<one>"\n42,0.5,2,'}};
  const second={name:"same.blif",text,levelFile:{name:"second.tsv",text:'ci\tnewCiLv\t__proto__\nclk\t7\tsecond graph'}};
  await collection.add([first,second],requests.begin());
  const firstId=collection.active(), secondId=collection.list()[1].id;
  const records=()=>document.model.nodes.filter(node=>node.ciInputData).map(node=>node.ciInputData);
  assert.deepEqual(records().map(row=>row.ci).sort(),["42","node_30"]);
  const original=records();
  collection.save({},storage);
  await collection.switchTo(secondId,requests.begin());
  assert.deepEqual(records().map(row=>row.ci),["clk"]);
  assert.deepEqual(records()[0].fields.at(-1),{name:"__proto__",value:"second graph"});
  collection.save({},storage);
  const archive=storage.load();
  assert.equal(archive.activeId,secondId);
  assert.equal(archive.entries[0].source.levelFile.text,first.levelFile.text);
  const current=collection.restore(archive);
  document=parse(current.source);
  assert.equal(records()[0].sourceName,"second.tsv");
  await collection.switchTo(firstId,requests.begin());
  assert.deepEqual(records(),original);
  assert.equal(records().find(row=>row.ci==="node_30").fields[1].value,"1.20");
  const legacy={...first,levelFile:{name:"legacy.level",text:"node_30 1"}};
  document=parse(legacy); collection.commit(legacy,firstId);
  assert.deepEqual(records(),[]);
  collection.save({},storage);
  const restoredLegacy=collection.restore(storage.load());
  document=parse(restoredLegacy.source);
  assert.deepEqual(records(),[]);
  await collection.switchTo(secondId,requests.begin());
  assert.equal(records()[0].ci,"clk","replacing another graph does not clear this graph's CI metadata");
});
