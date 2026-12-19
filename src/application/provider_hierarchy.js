import { normalizeProviderResult, ProviderDtoError } from "../contracts/data_provider.js";

export const PROVIDER_HIERARCHY_POLICY = Object.freeze({ maximumNodes: 2000, maximumDepth: 64, pageSize: 100 });
const invalid=(path,reason)=>new ProviderDtoError(path,reason);
const cancelled=error=>error?.name==="AbortError"||error?.code==="CANCELLED";
const keyFor=(revision,root,path)=>JSON.stringify([revision,root,path]);

// Derived tree state only. The client owns transport; the source manager owns
// this lifetime, while each panel can independently cancel its pending expansion.
export function createProviderHierarchy({activity,client,info,modules=[],signal,isCurrent=()=>true,reportFailure=()=>{},context={},skeleton}) {
  const designId=info.designId,revision=info.sourceRevision;
  const ownerContext=Object.freeze(Object.fromEntries(["documentId","sessionId","page","pageId","side","moduleName","viewScopeId"]
    .filter(key=>typeof context[key]==="string").map(key=>[key,context[key]])));
  const byModule=new Map(modules.map(module=>[module.name||module.canonicalId,module]));
  const roots=[...info.topModules].slice(0,PROVIDER_HIERARCHY_POLICY.maximumNodes),metadata=new Map(),pages=new Map();
  let disposed=false,nodeCount=roots.length,truncated=info.topModules.length>roots.length;
  const current=()=>!disposed&&!signal?.aborted&&isCurrent();
  function makeNode(root,path,moduleName,instanceName=null,instanceLabel=null,details={}) {
    const module=byModule.get(moduleName),moduleLabel=module?.displayName||moduleName;
    const childCount=details.childCount??(module?.cells && module.hydrated !== false ? module.cells.filter(cell=>cell.isHinst===true||cell.isHinst===undefined&&byModule.has(cell.moduleName||cell.type)).length : null);
    return Object.freeze({id:keyFor(revision,root,path),rootModuleName:root,moduleName,moduleLabel,instanceName,instanceLabel,
      canonicalOccurrencePath:Object.freeze([...path]),occurrencePath:Object.freeze([root,...path]),cycle:Boolean(details.isCycle),childCount});
  }
  for(const root of roots)metadata.set(keyFor(revision,root,[]),makeNode(root,[],root));
  if (skeleton) {
    skeleton = normalizeProviderResult("design.getHierarchy", skeleton);
    const root = skeleton.rootModuleName;
    if (skeleton.designId !== designId || skeleton.sourceRevision !== revision || !roots.includes(root) ||
        skeleton.nodes.length > PROVIDER_HIERARCHY_POLICY.pageSize ||
        skeleton.nodes.some(row => row.canonicalPath.length !== 1 || row.canonicalPath[0] !== row.canonicalId))
      throw invalid("$.result.nodes", "directory page does not match the current hierarchy");
    const accepted = skeleton.nodes.slice(0, PROVIDER_HIERARCHY_POLICY.maximumNodes - nodeCount);
    const children = accepted.map(row => makeNode(root, row.canonicalPath, row.moduleName, row.canonicalId, row.displayName, row));
    for (const child of children) metadata.set(child.id, child);
    nodeCount += children.length;
    const budget = accepted.length !== skeleton.nodes.length;
    const sourceTruncated = skeleton.truncated && skeleton.nextCursor === null;
    truncated ||= budget || sourceTruncated;
    pages.set(keyFor(revision, root, []), { loaded: true, children, budget, sourceTruncated,
      nextCursor: budget ? null : skeleton.nextCursor });
    if (!signal?.aborted && (budget || sourceTruncated)) {
      const code = budget ? "provider.hierarchy-budget" : "provider.hierarchy-source-truncated";
      report(Object.assign(new Error("Initial Provider hierarchy is partial"), { code }), root, [],
        { level: "warning", nodeCount: accepted.length });
    }
  }
  function snapshot(node) {
    const page=pages.get(node.id),atDepth=node.canonicalOccurrencePath.length>=PROVIDER_HIERARCHY_POLICY.maximumDepth;
    const children=Object.freeze((page?.children||[]).map(child=>snapshot(child)));
    return Object.freeze({...node,children,truncated:Boolean(page?.budget||page?.sourceTruncated||atDepth&&node.childCount!==0&&!node.cycle),providerChildren:Object.freeze({
      loaded:Boolean(page?.loaded||node.childCount===0),loading:Boolean(page?.job),hasMore:Boolean(page?.nextCursor),
      canLoad:!node.cycle&&!atDepth&&node.childCount!==0&&!page?.loaded&&!page?.budget,failed:Boolean(page?.failed)
    })});
  }
  function read() {
    const result=roots.map(root=>snapshot(metadata.get(keyFor(revision,root,[]))));
    Object.defineProperty(result,"truncated",{value:truncated,enumerable:false});return Object.freeze(result);
  }
  function report(error,root,path,extra={}) {
    try {Promise.resolve(reportFailure(error,{...ownerContext,operation:"provider.hierarchy",code:error?.code||"provider.hierarchy-failed",
      designId,documentRevision:revision,rootModuleName:root,occurrencePath:[...path],retainedPreviousTree:true,...extra})).catch(()=>{});}
    catch { /* Diagnostic sink failures cannot alter the tree or query result. */ }
  }
  function dispose() {disposed=true;for(const page of pages.values())page.job?.controller.abort();signal?.removeEventListener("abort",dispose);}
  signal?.addEventListener("abort",dispose,{once:true});

  function loadChildren(root,path,options={}) {
    let node,page,key;
    try {
      if(!current()||options.signal?.aborted)return Promise.resolve({status:"cancelled"});
      if(typeof root!=="string"||!Array.isArray(path)||path.length>PROVIDER_HIERARCHY_POLICY.maximumDepth||path.some(part=>typeof part!=="string"||!part))
        throw invalid("$.parentOccurrencePath","expected a bounded canonical occurrence path");
      key=keyFor(revision,root,path);node=metadata.get(key);
      if(!node)throw invalid("$.parentOccurrencePath","occurrence is not part of this loaded tree");
      path=node.canonicalOccurrencePath;
      page=pages.get(key)||{children:[],loaded:false,nextCursor:null};
      if(page.job)return page.job.promise;
      if(node.cycle||node.childCount===0||node.canonicalOccurrencePath.length>=PROVIDER_HIERARCHY_POLICY.maximumDepth||page.loaded&&(!options.more||!page.nextCursor))
        return Promise.resolve({status:"cached"});
      const remaining=PROVIDER_HIERARCHY_POLICY.maximumNodes-nodeCount;
      if(remaining<=0){truncated=true;const first=!page.budget;page.budget=true;page.nextCursor=null;pages.set(key,page);
        const error=Object.assign(new Error("Hierarchy display budget reached"),{code:"provider.hierarchy-budget"});
        if(first)report(error,root,path,{level:"warning"});return Promise.resolve({status:"partial"});}
      const controller=new AbortController(),abort=()=>controller.abort(),external=[signal,options.signal].filter(Boolean);
      for(const source of external)source.addEventListener("abort",abort,{once:true});
      const job={controller,promise:null},cursor=page.loaded&&options.more?page.nextCursor:null,limit=Math.min(PROVIDER_HIERARCHY_POLICY.pageSize,remaining);
      page.job=job;pages.set(key,page);
      const valid=()=>current()&&!controller.signal.aborted&&page.job===job;
      job.promise=(async()=>{
        let task;
        try {
          task=activity?.begin({
            channel:"background",showWhenIdle:true,operation:"provider.hierarchy",title:"Hierarchy",phase:"fetching",detail:"Loading child instances",
            signal:controller.signal,context:{...ownerContext,documentRevision:revision,rootModuleName:root}
          });
          task?.signal.addEventListener("abort",abort,{once:true});
          if(controller.signal.aborted||task?.signal.aborted)return {status:"cancelled"};
          const result=normalizeProviderResult("design.getHierarchy",await client.request("design.getHierarchy",{
            designId,revision,rootModuleName:root,parentOccurrencePath:[...path],depth:1,limit,cursor
          },{signal:controller.signal,isCurrent:valid,context:{...ownerContext,documentRevision:revision,rootModuleName:root,occurrencePath:[...path]}}));
          if(!valid())return {status:"cancelled"};
          if(result.designId!==designId||result.sourceRevision!==revision||result.rootModuleName!==root)
            throw invalid("$.result.rootModuleName","hierarchy response belongs to another design, revision or root");
          if(result.nodes.length>limit)throw invalid("$.result.nodes","hierarchy response exceeds the requested page size");
          if(result.nextCursor!==null&&(result.nextCursor===cursor||page.usedCursors?.has(result.nextCursor)))
            throw invalid("$.result.nextCursor","hierarchy cursor did not advance");
          const children=[];
          for(let index=0;index<result.nodes.length;index++){
            const row=result.nodes[index],rowPath=row.canonicalPath;
            if(rowPath.length!==path.length+1||path.some((part,offset)=>part!==rowPath[offset])||rowPath.at(-1)!==row.canonicalId)
              throw invalid(`$.result.nodes[${index}].canonicalPath`,"expected a direct child in the requested occurrence");
            const childKey=keyFor(revision,root,rowPath);
            if(metadata.has(childKey))throw invalid(`$.result.nodes[${index}].canonicalPath`,"hierarchy page repeats a loaded occurrence");
            children.push(makeNode(root,rowPath,row.moduleName,row.canonicalId,row.displayName,row));
          }
          // Other branch requests may have committed while this page was in flight.
          const available=PROVIDER_HIERARCHY_POLICY.maximumNodes-nodeCount,accepted=children.slice(0,available);
          if(accepted.length!==children.length){truncated=true;page.budget=true;}
          for(const child of accepted)metadata.set(child.id,child);
          nodeCount+=accepted.length;page.children=[...page.children,...accepted];page.loaded=true;
          if(cursor!==null)(page.usedCursors??=new Set()).add(cursor);
          page.nextCursor=page.budget?null:result.nextCursor;page.sourceTruncated=result.truncated&&result.nextCursor===null;page.failed=false;
          if(page.nextCursor===null)page.usedCursors=null;
          truncated||=page.sourceTruncated;
          if(page.budget)report(Object.assign(new Error("Hierarchy display budget reached"),{code:"provider.hierarchy-budget"}),root,path,{level:"warning"});
          else if(page.sourceTruncated)report(Object.assign(new Error("Provider returned a partial hierarchy"),{code:"provider.hierarchy-source-truncated"}),root,path,
            {level:"warning",nodeCount:accepted.length});
          if(accepted.some(child=>child.canonicalOccurrencePath.length===PROVIDER_HIERARCHY_POLICY.maximumDepth&&child.childCount>0&&!child.cycle)){
            truncated=true;report(Object.assign(new Error("Hierarchy depth display budget reached"),{code:"provider.hierarchy-depth-budget"}),root,path,{level:"warning"});
          }
          return {status:page.budget?"partial":"committed"};
        }catch(error){
          let active=!disposed&&!signal?.aborted&&!controller.signal.aborted&&page.job===job;
          if(active)try{active=isCurrent();}catch{ /* Keep the original error if a scope query also fails. */ }
          if(!active||cancelled(error))return {status:"cancelled"};
          page.failed=true;report(error,root,path);return {status:"failed",error};
        }finally{
          if(page.job===job)page.job=null;
          for(const source of external)source.removeEventListener("abort",abort);
          task?.signal?.removeEventListener("abort",abort);
          try{task?.finish();}catch(error){
            if(!disposed&&!controller.signal.aborted)report(error,root,path,{operation:"provider.hierarchy.activity",level:"warning"});
          }
        }
      })();
      return job.promise;
    }catch(error){if(!disposed&&!cancelled(error))report(error,typeof root==="string"?root:"",Array.isArray(path)?path.filter(part=>typeof part==="string").slice(0,64):[]);return Promise.resolve({status:"failed",error});}
  }
  // Consult only the authenticated directory of this source. In particular
  // a display label cannot stand in for the owning definition of a path.
  function moduleAt(root, path) {
    return current() ? metadata.get(keyFor(revision, root, path))?.moduleName : undefined;
  }
  return Object.freeze({kind:"provider-hierarchy",read,loadChildren,moduleAt,dispose});
}
