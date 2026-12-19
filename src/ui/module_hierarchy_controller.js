import {
  filterModuleHierarchy,
  getModuleHierarchyTarget,
  renderModuleHierarchyPanel,
  readHierarchyIdentity
} from "./module_hierarchy_panel.js";

export function createModuleHierarchyController({
  container,
  panel = null,
  filterInput = null,
  getHierarchy,
  getCurrentModuleName,
  getCurrentOccurrenceContext,
  navigate,
  compareInstances,
  reportFailure = () => {}
}) {
  if (!container || typeof getHierarchy !== "function" || typeof navigate !== "function") {
    throw new Error("Module hierarchy controller requires container, hierarchy query and navigation port");
  }
  let hierarchy = null, hierarchySource = null, requests = null, generation = 0, disposed = false;
  let pair = {};
  let navigationId = 0;
  const isProvider = value => value?.kind === "provider-hierarchy";
  function cancelRequests() { generation++; requests?.abort(); requests=null; }
  function report(error, details = {}) {
    if(disposed||error?.name==="AbortError"||error?.code==="CANCELLED")return;
    try {reportFailure(error,{operation:"provider.hierarchy.ui",code:error?.code||"provider.hierarchy-ui-failed",...details});}
    catch { /* Reporting cannot interrupt the existing tree or navigation. */ }
  }
  function runNavigation(run, details) {
    const source = hierarchySource, id = ++navigationId;
    const failed = error => {
      if (disposed || id !== navigationId || source !== hierarchySource) return;
      try {
        const current = getHierarchy();
        if (source ? source !== current : isProvider(current)) return;
      } catch (cause) {
        report(error, { ...details, scopeQueryError: cause, retainedPreviousView: true });
        return;
      }
      report(error, { ...details, retainedPreviousView: true });
    };
    try { Promise.resolve(run()).catch(failed); }
    catch (error) { failed(error); }
  }
  function sameSource(source,ticket) {
    if(disposed||ticket!==generation||panel&&!panel.open||hierarchySource!==source)return false;
    try {return getHierarchy()===source;}
    catch(error){report(error,{code:"provider.hierarchy-source-query-failed"});return false;}
  }
  function render() {
    if (disposed || panel && !panel.open) return false;
    const value=getHierarchy(),source=isProvider(value)?value:null;
    if(source!==hierarchySource){cancelRequests();hierarchySource=source;pair={};navigationId++;}
    hierarchy = source ? source.read() : value;
    renderFilteredHierarchy();
    return true;
  }
  function renderFilteredHierarchy() {
    if(hierarchySource)hierarchy=hierarchySource.read();
    const query = filterInput?.value || "";
    const filtered = filterModuleHierarchy(hierarchy, query);
    container.innerHTML = filtered
      ? renderModuleHierarchyPanel(filtered, getCurrentModuleName?.() || null, {
        currentOccurrenceContext: getCurrentOccurrenceContext?.(),
        pair: hierarchySource && compareInstances ? pair : null,
        emptyMessage: query.trim() ? "No matching module or instance" : "No modules"
      })
      : "";
  }
  function chooseInstance(button) {
    if (!hierarchySource || !compareInstances || button.disabled || button.isConnected === false) return;
    if (getHierarchy() !== hierarchySource) { render(); return; }
    // Resolve only within the current provider's bounded directory. Never
    // reconstruct escaped paths from a label or trust a stale DOM node.
    const nodes = new Map();
    const visit = node => { nodes.set(node.id, node); node.children.forEach(visit); };
    hierarchySource.read().forEach(visit);
    const side = button.dataset.hierarchyCompare;
    if (side === "apply") {
      const scope = item => {
        const node = nodes.get(item?.id);
        if (!node || node.moduleName !== item.moduleName || !node.canonicalOccurrencePath.length)
          throw Object.assign(new Error("Instance is no longer available"), { code: "hierarchy.stale-instance" });
        return { moduleName: node.moduleName, rootModuleName: node.rootModuleName, occurrencePath: [...node.canonicalOccurrencePath] };
      };
      runNavigation(() => compareInstances({ left: scope(pair.left), right: scope(pair.right) }),
        { operation: "navigation.hierarchy.compare" });
      return;
    }
    const node = nodes.get(button.dataset.hierarchyNode);
    if (!node || !node.canonicalOccurrencePath.length || node.cycle || !["left", "right"].includes(side)) return;
    const other = side === "left" ? "right" : "left";
    if (pair[other]?.id === node.id) pair[other] = pair[side];
    pair[side] = pair[side]?.id === node.id ? null : node;
    renderFilteredHierarchy();
  }
  function handleExpand(event) {
    const button=event.target.closest?.("[data-provider-hierarchy-action]");
    const action=button?.dataset?.providerHierarchyAction;
    if(action!=="expand"&&action!=="more")return false;
    if(disposed||panel&&!panel.open||!hierarchySource||button.disabled||button.isConnected===false)return true;
    let identity;
    try {
      const source=hierarchySource;
      if(getHierarchy()!==source){render();return true;}
      identity=readHierarchyIdentity(button.dataset,"providerHierarchy");
      requests ||= new AbortController();const ticket=generation;
      const pending=source.loadChildren(identity.rootModuleName,identity.occurrencePath,{more:action==="more",signal:requests.signal});
      void Promise.resolve(pending).then(()=>{
        if(!sameSource(source,ticket))return;
        renderFilteredHierarchy();
      }).catch(error=>{if(sameSource(source,ticket))report(error,identity);});
      if(!disposed&&source===hierarchySource&&(!panel||panel.open))renderFilteredHierarchy();
    }catch(error){report(error,identity);}
    return true;
  }
  function handleClick(event) {
    if(disposed)return false;
    const picker = event.target.closest?.("[data-hierarchy-compare]");
    if (picker?.dataset?.hierarchyCompare) {
      try { chooseInstance(picker); }
      catch (error) { report(error, { operation: "navigation.hierarchy.compare", retainedPreviousView: true }); }
      return true;
    }
    if(handleExpand(event))return true;
    const moduleName = getModuleHierarchyTarget(event);
    if (!moduleName) return false;
    const link = event.target.closest?.("[data-module-hierarchy-name]");
    let navigation;
    if (link?.dataset && ("moduleHierarchyLocal" in link.dataset || "moduleHierarchyPathJson" in link.dataset)) {
      const local = "moduleHierarchyLocal" in link.dataset;
      try {
        if (link.isConnected === false) return false;
        if (local ? hierarchySource : !hierarchySource || getHierarchy() !== hierarchySource) {
          render();
          return false;
        }
        navigation = readHierarchyIdentity(link.dataset);
      } catch (error) {
        report(error, local ? { operation: "navigation.hierarchy", code: "hierarchy.invalid-identity",
          targetModuleName: moduleName, retainedPreviousView: true } : {});
        return false;
      }
    }
    if (filterInput) filterInput.value = "";
    if (panel) panel.open = false;
    cancelRequests();
    const currentContext = getCurrentOccurrenceContext?.();
    if (moduleName === getCurrentModuleName?.() && (
      sameOccurrenceContext(navigation, currentContext) ||
      (!currentContext && navigation?.occurrencePath?.length === 0)
    )) return false;
    runNavigation(() => navigate(moduleName, navigation), {
      operation: "navigation.hierarchy", targetModuleName: moduleName, ...navigation
    });
    return true;
  }
  function handleFilter() {
    if (disposed || panel && !panel.open) return false;
    if(hierarchySource&&getHierarchy()!==hierarchySource)return render();
    if (!hierarchy) return render();
    renderFilteredHierarchy();
    return true;
  }
  container.addEventListener("click", handleClick);
  filterInput?.addEventListener("input", handleFilter);
  const handleToggle = () => {
    if (panel?.open) render();
    else {cancelRequests();hierarchy = null;}
  };
  panel?.addEventListener("toggle", handleToggle);
  return Object.freeze({
    render,
    handleClick,
    handleFilter,
    dispose() {
      disposed=true;cancelRequests();hierarchy=null;hierarchySource=null;pair={};
      container.removeEventListener?.("click", handleClick);
      filterInput?.removeEventListener?.("input", handleFilter);
      panel?.removeEventListener?.("toggle", handleToggle);
    }
  });
}

function sameOccurrenceContext(left, right) {
  const leftPath = left?.occurrencePath || [];
  const rightPath = right?.occurrencePath || [];
  const leftRoot = left?.rootModuleName || null;
  const rightRoot = right?.rootModuleName || null;
  return leftRoot === rightRoot && leftPath.length === rightPath.length &&
    leftPath.every((segment, index) => segment === rightPath[index]);
}
