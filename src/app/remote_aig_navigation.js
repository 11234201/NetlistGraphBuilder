import { checkScope, invalid, number, pageRows, reference } from "./remote_object_queries.js";
import { runViewportCommand } from "./remote_viewport_commands.js";
import { parseFocusDepths } from "../contracts/remote_navigation.js";
import { aigBindingFor, aigDefinitionRef, matchesAigRoot } from "../contracts/aig_identity.js";

// Page the two adjacency lists in fanin-first order without copying the full fanout.
function connectionPage(item, {incoming,outgoing}, group, page) {
  if (group === "incoming") return pageRows(incoming,page);
  if (group === "outgoing") return pageRows(outgoing,page);
  if (group !== "connections") throw invalid("INVALID_ARGUMENT","Unknown AIG connection group");
  if (item.source !== undefined && item.target !== undefined) return pageRows([item.source,item.target],page);
  return pageRows({
    length: incoming.length + outgoing.length,
    slice(start,end) {
      const offset = incoming.length;
      if (start >= offset) return outgoing.slice(start - offset,end - offset);
      return incoming.slice(start,end).concat(outgoing.slice(0,Math.max(0,end - offset)));
    }
  },page);
}

export function createRemoteAigNavigation(domain) {
  const connectionIds = id => domain.navigation.connections(id,{idsOnly:true});
  function resolve(key,view) {
    const outer = reference(key);
    checkScope(outer,view);
    const ref = outer?.objectRef || outer;
    checkScope(ref,view);
    const field = ref?.sourceId !== undefined ? "sourceId" : ref?.mappedName !== undefined ? "mappedName" : null;
    const id = typeof ref === "string" ? ref : field ? ref[field] : ref?.localId ?? ref?.id;
    const slot = ref?.slot !== undefined && ref.nodeId;
    let object = slot ? connectionIds(ref.nodeId).incoming.map(id => domain.navigation.object(id)).find(e => String(e.slot) === String(ref.slot)) :
      field ? null : domain.navigation.object(id);
    if (!object && !slot && id && (field || typeof ref === "string")) {
      const ids = domain.navigation.named(id,field);
      if (ids.length > 1) throw invalid("AMBIGUOUS_OBJECT","Choose a canonical AIG object ID",{candidates:ids});
      if (ids.length) object = domain.navigation.object(ids[0]);
    }
    if (!object) throw invalid("OBJECT_NOT_FOUND","Choose an object in the current AIG");
    return object;
  }
  function record(object,view) {
    return object && {id:object.id,kind:object.kind || "edge",name:object.label || object.id,
      documentId:view.documentId,sourceRevision:view.sourceRevision,graphId:view.graphId,
      ...(view.mapping?.nodeId === object.id && view.selectedId === object.id && {binding:view.mapping})};
  }
  const dispatch = (name,...args) => domain.routeCommand(name,() => {},args);
  return async (job,view) => {
    const {name,args,opts} = job, [group,action] = name.split(" ");
    const nav = domain.navigation, fresh = nav.read;
    const options = { reportToCommand: true };
    async function confirmed(operation) {
      const result = await operation;
      if (result === null || result?.status === "cancelled" || result?.status === "superseded") {
        throw new DOMException("Navigation cancelled or superseded","AbortError");
      }
      const next = fresh();
      if (!next) throw invalid("STALE_REFERENCE","The AIG workspace changed");
      checkScope(view,next);
      if (result?.status === "blocked") throw invalid(result.code, result.code === "OUTSIDE_PATH"
        ? "Object is outside Show Path" : "Object could not be displayed in the current view");
      return next;
    }
    if (group === "selection" || name === "search open") {
      if (action === "set" || name === "search open") {
        const object = resolve(args[0],view);
        const search = name === "search open";
        const binding = search && job.binding ? aigBindingFor(object, job.binding) : null;
        if (search && job.binding && !binding) throw invalid("STALE_REFERENCE","Search binding is no longer available");
        const current = await confirmed(nav.select(object.id,search,binding));
        if (current.selectedId !== object.id) throw invalid("OBJECT_NOT_VISIBLE","Object is outside the active view");
      } else if (action === "clear") nav.select(null,false);
      else if (action === "zoom") {
        if (view.analysisResultId) {
          if (nav.zoom() === false) throw invalid("OUTSIDE_VIEW","No visible structure selection");
          return {selection:null,tabs:["analysis"]};
        }
        if (!view.selectedId) throw invalid("NO_SELECTION","Select an AIG object first");
        await confirmed(nav.zoom(view.selectedId));
      }
      const selection = record(nav.object(fresh().selectedId),fresh()) || null;
      return {selection,tabs:selection ? ["summary","connections","source","analysis"] : []};
    }
    if (group === "focus" || group === "view") {
      if (group === "view") {
        if (action === "focused" && !view.focusedRootNodeIds.length && (view.analysisResultId || !nav.object(view.selectedId)?.kind))
          throw invalid("NO_SELECTION","Select an AIG node to focus");
        const current = await confirmed(dispatch("setViewMode",action,options));
        if (current.viewMode !== action) throw invalid("FOCUS_REJECTED","Requested view could not be applied");
      } else if (action === "depth") {
        const fanin = number(opts.fanin ?? view.faninDepth,"fanin"), fanout = number(opts.fanout ?? view.fanoutDepth,"fanout");
        if (![fanin,fanout].every(n => Number.isInteger(n) && n >= 0)) throw invalid("INVALID_ARGUMENT","Depth must be unsigned");
        if (opts.fanin !== undefined || opts.fanout !== undefined) await confirmed(nav.depth(fanin,fanout));
      } else if (action === "clear") await confirmed(dispatch("clearFocusedRoots",options));
      else if (action !== "list") {
        const ids = args.map(value => {
          const item = resolve(value,view);
          if (!item.kind || item.source !== undefined && item.target !== undefined) throw invalid("INVALID_ROOT","Choose an AIG node");
          if (["activate","remove"].includes(action) && !view.focusedRootNodeIds.includes(item.id)) throw invalid("ROOT_NOT_FOUND","Unknown Focused root");
          return item.id;
        });
        if (opts.occurrence !== undefined) throw invalid("DOMAIN_MISMATCH","AIG objects have no hierarchy occurrence");
        await confirmed(nav.roots(action,ids,action === "remove" ? undefined : ids.at(-1),false,parseFocusDepths(opts),options));
        const after = fresh().focusedRootNodeIds;
        if (ids.some(id => after.includes(id) === (action === "remove"))) throw invalid("FOCUS_REJECTED","Focused roots could not be applied");
      }
      const state = fresh();
      return {roots:state.focusedRootNodeIds.filter(id => matchesAigRoot(nav.object(id), opts.filter)),active:state.activeFocusedRootNodeId,
        mode:state.viewMode,fanin:state.faninDepth,fanout:state.fanoutDepth};
    }
    if (group === "viewport") return runViewportCommand(job,view.viewport,view.mount,
      next => domain.viewport.commit("domain",next),() => dispatch("fitToView")) || fresh().viewport;
    if (group === "history") {
      const delta = action === "back" ? -1 : 1;
      if (!nav.canNavigate(delta)) throw invalid("HISTORY_BOUNDARY","No view in that direction");
      const current = await confirmed(dispatch("navigateViewHistory",delta,options));
      return {graphId:current.graphId,roots:current.focusedRootNodeIds,viewport:current.viewport};
    }
    if (group !== "inspect") throw invalid("DOMAIN_MISMATCH","This command requires a Netlist workspace");
    if (!args[0] && view.analysisResultId) throw invalid("NO_SELECTION","Specify an AIG object or clear the analysis result");
    const item = resolve(args[0] || view.selectedId,view);
    const info = record(item,view);
    if (action === "follow") {
      const current = await confirmed(nav.select(item.id,true));
      if (current.selectedId !== item.id) throw invalid("OBJECT_NOT_VISIBLE","Object is outside the active view");
      return {selection:record(item,current)};
    }
    if (action === "copy") {
      const ref = reference(args[0]), field = ref?.field || "id";
      if (field === "id") return item.id;
      if (field === "definition") {
        const definition = aigDefinitionRef(item);
        if (!definition) throw invalid("FIELD_NOT_FOUND","No unique defining signal for this AIG object");
        return definition.id;
      }
      const index = Number(ref.index ?? 0);
      if (!Number.isSafeInteger(index) || index < 0) throw invalid("INVALID_ARGUMENT","Invalid source field index");
      const value = {name:item.primaryNameMapping?.name || item.label,source:item.sourceRefs?.[index]?.id,
        mapping:item.nameMappings?.[index]?.name}[field];
      if (value === undefined) throw invalid("FIELD_NOT_FOUND","No such AIG source field");
      return value;
    }
    if (action === "tooltip") return {object:info,text:view.mount.querySelector(`[data-domain-object="${CSS.escape(item.id)}"] title`)?.textContent || item.description || info.name};
    if (action === "connections" && ["sources","mappings"].includes(opts.group)) {
      const rows = opts.group === "sources" ? item.sourceRefs : item.nameMappings;
      const page = pageRows(rows || [],opts["page-number"]);
      if (page.page > 1 && !page.items.length) throw invalid("PAGE_OUT_OF_RANGE","Source page is out of range");
      return {...page,object:info,group:opts.group};
    }
    if (action === "connections") {
      const group = opts.group || "connections";
      const page = connectionPage(item,connectionIds(item.id),group,opts["page-number"]);
      const items = page.items.map(id => {
        const edge = nav.object(id);
        return {...record(edge,view),source:edge.source,target:edge.target,slot:edge.slot};
      });
      return {...page,items,object:info,group};
    }
    const fields = {summary:info,get connections() {
      const edges = connectionIds(item.id);
      return {incoming:edges.incoming.length,outgoing:edges.outgoing.length};
    },source:{
      id:item.id,description:item.description,source:item.source,target:item.target,slot:item.slot,sourceRefs:item.sourceRefs,nameMappings:item.nameMappings},
      get analysis() { return {...nav.analysis(item.id), ...(item.kind ? {topologyLevel:item.level} : {}),
        ...(item.levelReport ? {levelReport:item.levelReport} : {})}; }};
    if (opts.tab && !Object.hasOwn(fields,opts.tab)) throw invalid("INVALID_ARGUMENT","Unknown AIG inspector tab");
    return {object:info,...(opts.tab ? {[opts.tab]:fields[opts.tab]} : fields)};
  };
}
