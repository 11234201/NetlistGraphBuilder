export function createCompareCommands({read,modules,controls,enter,apply,exit,clearTiming,setSide,changeOutput,summary}) {
  return function runCompareCommand({name,args,opts}) {
    const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
    const status = read, active = read().active;
    const after = pending => pending?.then ? pending.then(status) : status();
    const elements = controls();
    if (name === "compare status") return status();
    if (name === "compare enter") {
      if (!active && (modules().length) < 2) fail("COMPARE_UNAVAILABLE","Compare requires two modules");
      if (!active) return after(enter());
      return status();
    }
    if (!active) fail("DOMAIN_MISMATCH","Enter Compare first");
    const side = args[0] === "A" ? "left" : "right";
    if (name === "compare module") {
      if (!modules().includes(args[1])) fail("MODULE_NOT_FOUND","Unknown module");
      (side === "left" ? elements.leftModuleSelect : elements.rightModuleSelect).value = args[1];
    } else if (name === "compare apply") {
      if (elements.leftModuleSelect.value === elements.rightModuleSelect.value) fail("INVALID_PAIR","Choose two different modules");
      return after(apply());
    } else if (name === "compare exit") return after(exit());
    else if (name === "compare clear-timing") return after(clearTiming(side));
    else if (name === "compare side") setSide(side);
    else if (name === "compare outputs") return [...elements.compareOutputSelect.options].filter(o => o.value).map(o => ({id:o.value,name:o.textContent}));
    else if (name === "compare summary") return { ...status(), analysis:summary() };
    else if (name === "compare cone") {
      const output = opts.whole ? "" : args[0];
      if (![...elements.compareOutputSelect.options].some(option => option.value === output)) fail("OUTPUT_NOT_FOUND","Choose a shared module output");
      const depth = opts.depth ? Number(opts.depth) : null;
      if (depth !== null) {
        if (!Number.isInteger(depth) || depth < 1 || depth > 99) fail("INVALID_ARGUMENT","Invalid cone depth");
      }
      elements.compareOutputSelect.value = output;
      return after(changeOutput({target:elements.compareOutputSelect}, depth));
    } else return undefined;
    return status();
  };
}
