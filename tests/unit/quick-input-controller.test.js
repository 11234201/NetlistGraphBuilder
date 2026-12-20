import assert from "node:assert/strict";
import test from "node:test";
import { createQuickInputController as createController, isEditableInputTarget } from "../../src/ui/quick_input_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createProcessLogController } from "../../src/ui/process_log_controller.js";
import { createInputController } from "../../src/app/input_controller.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { getQuickInputPriority } from "../../src/app/quickInput.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { aigLevelFailureDetails, readAigLevelFile, readAigSourceFile, requireAigLevelTarget } from "../../src/app/aig_level_input.js";
import { createAigSourceActions } from "../../src/app/aig_source_actions.js";
import { AIG_IMPORT_LIMITS } from "../../src/domains/aig/aig_diagnostics.js";

function createQuickInputController(options) {
  return createController({ importRequests: createImportRequests(), readLevelFile:readAigLevelFile, ...options });
}

function eventTarget() {
  const listeners = {};
  return {
    listeners,
    addEventListener(type, handler) { listeners[type] = handler; }
  };
}

function inputElements() {
  const makeTarget = () => ({ ...eventTarget(), value: "", focus() {}, setSelectionRange() {} });
  const controls = Object.fromEntries(["text-submit", "text-status", "aig-input-options", "aig-input-view", "bulk-text-expand", "bulk-text-clear"]
    .map((name) => [`[data-${name}]`, { ...makeTarget(), hidden: true, disabled: false }]));
  controls["[data-aig-input-view]"].value = "abc";
  return {
    netlistInput: makeTarget(), timingInput: makeTarget(), levelInput: makeTarget(), goldenInput: makeTarget(), libertyInput: makeTarget(),
    pasteNetlistButton: makeTarget(), pasteTimingButton: makeTarget(), pasteAigButton: makeTarget(), pasteLevelButton: makeTarget(),
    closeTextButton: makeTarget(), cancelTextButton: makeTarget(),
    textForm: { ...makeTarget(), requestSubmit() {}, querySelector: (selector) => controls[selector] },
    textInput: makeTarget(), textTitle: {}, textDescription: {},
    textDialog: { ...eventTarget(), open: false, showModal() { this.open = true; }, close() { this.open = false; } },
    dropOverlay: { setAttribute() {} },
    body: { classList: { add() {}, remove() {} } }
  };
}

test("JSON paste reuses a prepared attachment, ignores unrelated text and cannot outlive newer work", async () => {
  const elements = inputElements(), windowTarget = eventTarget(), activity = createWorkbenchActivity();
  const importRequests = createImportRequests(activity), prior = importRequests.begin({operation:"before"});
  const loaded = [], errors = [], prepared = { timing: {} };
  let finish, signal;
  const parseJsonAttachmentFile = (_file, options) => {
    assert.equal(options.clipboard, true);
    signal = options.signal;
    return new Promise((resolve, reject) => { finish = (result, error) => error ? reject(error) : resolve(result); });
  };
  createQuickInputController({ elements, windowTarget, importRequests, parseJsonAttachmentFile, setStatus() {},
    logProcess: (_level, _phase, _msg, details) => errors.push(details),
    loadText: (text, options) => loaded.push({text, options}) });
  const paste = () => windowTarget.listeners.paste({ clipboardData:{getData:() => '{"points":{}}'}, preventDefault() {} });
  const first = paste();
  assert.ok(prior.isCurrent());
  finish({kind:"unrelated"});
  await first;
  assert.ok(prior.isCurrent());
  const late = paste();
  const next = importRequests.begin({operation:"other"});
  assert.ok(signal.aborted);
  finish({kind:"timing", prepared});
  await late;
  next.finish();
  const cancelled = paste();
  assert.ok(activity.cancelChannel());
  assert.ok(signal.aborted);
  finish(null, Error("obsolete"));
  await cancelled;
  assert.deepEqual([loaded, errors], [[], []]);
  const failed = paste();
  const error = Object.assign(Error("Malformed"), {line:12,workerPhase:"parse"});
  finish(null, error);
  await failed;
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, error);
  assert.equal(errors[0].operation, "paste-json");
  assert.equal(errors[0].phase, "parse");
  const ready = paste();
  finish({kind:"timing", prepared});
  await ready;
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].options.preparedAttachment, prepared);
  assert.equal(loaded[0].text, undefined);
  assert.equal(activity.snapshot().foreground, null);
});

test("a clipboard probe takes the idle foreground and rejects cancelled or retargeted results", async () => {
  for (const action of ["finish", "cancel", "retarget", "reject"]) {
    const windowTarget = eventTarget(), activity = createWorkbenchActivity({ delayMs: 0 });
    const importRequests = createImportRequests(activity), prior = importRequests.begin({ operation: "before" });
    const result = {};
    result.promise = new Promise((resolve, reject) => Object.assign(result, { resolve, reject }));
    let documentRevision = 1;
    const unexpected = [];
    createQuickInputController({ elements: inputElements(), windowTarget, importRequests,
      readClipboardTarget: () => ({ documentRevision }), parseJsonAttachmentFile: () => result.promise,
      loadText: () => unexpected.push("load"), setStatus: () => unexpected.push("status"),
      logProcess: () => unexpected.push("log") });
    const pending = windowTarget.listeners.paste({ clipboardData:{getData:() => '{"points":{}}'}, preventDefault() {} });
    assert.equal(activity.snapshot().foreground.operation, "before");
    if (action === "cancel") assert.equal(activity.cancelChannel(), true);
    else prior.finish();
    assert.equal(activity.snapshot().foreground?.operation, "import.clipboard");
    if (action === "retarget" || action === "reject") documentRevision++;
    else assert.equal(activity.cancelChannel(), true);
    if (action === "reject") result.reject(Error("late"));
    else result.resolve({ kind:"timing", prepared:{} });
    await pending;
    assert.deepEqual(unexpected, []);
    assert.equal(activity.snapshot().foreground, null);
  }
});

test("a broken target reader releases clipboard work and keeps the original scope failure", async () => {
  const windowTarget = eventTarget(), activity = createWorkbenchActivity(), errors = [];
  const error = new Error("invalid snapshot", {cause:new Error("bad occurrence")});
  createQuickInputController({ elements: inputElements(), windowTarget, importRequests:createImportRequests(activity),
    readClipboardTarget() { throw error; }, parseJsonAttachmentFile:assert.fail, setStatus() {},
    logProcess(_level, _phase, _message, details) { errors.push(details); throw Error("broken log"); } });
  await windowTarget.listeners.paste({clipboardData:{getData:() => "{}"}, preventDefault() {}});
  assert.equal(activity.snapshot().foreground, null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].operation, "paste-json");
  assert.equal(errors[0].phase, "target");
  assert.equal(errors[0].error, error);
});

test("modal dialogs isolate clipboard and drops without interrupting the prior import", async () => {
  const elements = inputElements(), windowTarget = eventTarget(), importRequests = createImportRequests();
  const prior = importRequests.begin(), loaded = [];
  let modal = true, prevented = 0;
  windowTarget.document = { querySelector: selector => selector === "dialog[open]" && modal };
  createQuickInputController({ elements, windowTarget, importRequests, setStatus() {},
    loadText: text => loaded.push(text) });
  const text = "module clipboard; endmodule", files = [{ name: "x.v", text: async () => text }];
  const dataTransfer = { files, types: ["Files"] }, preventDefault = () => prevented++;
  const paste = { clipboardData: { getData: () => text }, preventDefault };
  await windowTarget.listeners.paste(paste);
  await windowTarget.listeners.paste({ clipboardData: dataTransfer, preventDefault });
  assert.equal(prevented, 0);
  for (const name of ["dragenter", "dragover", "drop"]) windowTarget.listeners[name]({ dataTransfer, preventDefault });
  assert.equal(prevented, 3);
  assert.equal(dataTransfer.dropEffect, "none");
  assert.ok(prior.isCurrent());
  modal = false;
  await windowTarget.listeners.paste({ ...paste, target: { closest: () => true } });
  assert.ok(prior.isCurrent());
  await windowTarget.listeners.paste(paste);
  assert.deepEqual(loaded, [text]);
});

test("oversized Open design AIG does not read the body or skip the next graph", async () => {
  const loaded = [], errors = [];
  const controller = createQuickInputController({ elements: inputElements(), readAigFile: readAigSourceFile, setStatus() {},
    loadText: (_text, options) => loaded.push([options.label, Boolean(options.append)]),
    logProcess: (_level, _scope, _message, details) => errors.push(details) });
  const receipt = await controller.loadFiles([
    { name: "huge.blif", size: AIG_IMPORT_LIMITS.sourceCharacters * 3 + 4, text: assert.fail },
    { name: "next.blif", text: async () => ".model x\n.end" }
  ]);
  assert.deepEqual(receipt.files.map(file => file.status), ["failed", "committed"]);
  assert.deepEqual(loaded, [["next.blif", false]]);
  assert.deepEqual(errors.map(error => error.code), ["aig.source-limit"]);
});

test("AIG file, drop, direct paste and dialog share the cancellable input request", async () => {
  const elements = inputElements(), windowTarget = eventTarget(), loaded = [];
  const controller = createQuickInputController({ elements, windowTarget, setStatus() {}, schedule: (run) => run(),
    loadText: async (text, options) => { loaded.push({ text, ...options }); } });
  const text = '.model m\n.inputs a\n.outputs a\n.end';
  await elements.netlistInput.listeners.change({ target: { files: [{ name: 'sample.BLIF', text: async () => text }] } });
  await controller.loadFiles([{ name: 'sample.txt', text: async () => text }]);
  await windowTarget.listeners.paste({ clipboardData: { getData: () => text }, preventDefault() {} });
  elements.pasteAigButton.listeners.click();
  assert.equal(elements.textTitle.textContent, 'Paste AIG');
  elements.textInput.value = text;
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.equal(elements.textDialog.open, false);
  assert.equal(loaded.length, 4);
  assert.ok(loaded.every((entry) => entry.kind === 'aig' && entry.text === text && entry.request));
  assert.ok(loaded.slice(0, -1).every((entry) => !entry.request.isCurrent()));
  assert.equal(loaded.at(-1).request.isCurrent(), true);
});

test("a Level editor or picker stays bound to its original graph across a collection switch", async () => {
  const elements = inputElements(), requests = createImportRequests(), log = createProcessLog();
  const reached = [];
  const collection = createAigCollection({ validate() {}, render() {},
    activate(source, view) { collection.commit(source, view.graphId); }
  });
  collection.commit({ name: "same.blif", text: "first" });
  await collection.add([{ name: "same.blif", text: "second" }], requests.begin());
  const controller = createQuickInputController({ elements, windowTarget: eventTarget(), importRequests: requests,
    getLevelTarget: collection.active, setStatus() {}, schedule: (run) => run(),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    loadText(_text, { levelTarget }) {
      requireAigLevelTarget(collection.active(), levelTarget);
      reached.push(levelTarget);
    }
  });
  controller.openDialog("level");
  elements.textInput.value = "a 3";
  elements.levelInput.listeners.click();
  elements.netlistInput.listeners.click?.();
  await collection.switchTo("g2", requests.begin());
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.equal(elements.textDialog.open, true);
  assert.equal(log.entries().at(-1).details.code, "aig.level.graph-changed");
  const file = { name: "inputs.level", text: async () => "a 3" };
  await elements.levelInput.listeners.change({ target: { files: [file] } });
  assert.equal(log.entries().at(-1).details.code, "aig.level.graph-changed");
  const generic = { name: "levels.txt", text: async () => "point at_level\na 3" };
  await elements.netlistInput.listeners.change({ target: { files: [generic] } });
  assert.equal(log.entries().at(-1).details.code, "aig.level.graph-changed");
  assert.deepEqual(reached, []);
  controller.closeDialog();
  controller.openDialog("level");
  elements.textInput.value = "a 4";
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.deepEqual(reached, ["g2"]);
  let finish;
  const pending = elements.levelInput.listeners.change({ target: { files: [{ name: file.name,
    text: () => new Promise((resolve) => { finish = resolve; }) }] } });
  await collection.switchTo("g1", requests.begin());
  finish("a 8");
  await pending;
  assert.deepEqual(reached, ["g2"], "a read superseded after the picker closes never reaches the next graph");
});

test("file read, detection, batch and paste failures log context and preserve cancellation/stale guards", async () => {
  const elements = inputElements(), windowTarget = eventTarget(), log = createProcessLog();
  const failure = new Error("read or import failed");
  const controller = createQuickInputController({ elements, windowTarget, setStatus() {},
    loadText: async () => { throw failure; }, schedule: (task) => task(),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }) });
  const file = { name: "broken.v", text: async () => { throw failure; } };
  await elements.netlistInput.listeners.change({ target: { files: [file] } });
  assert.equal(log.entries().at(-1).details.fileName, "broken.v");
  assert.equal(log.entries().at(-1).details.error.stack, failure.stack);
  await controller.loadFiles([{ name: "unknown.bin", text: async () => "unrecognized" }]);
  assert.equal(log.entries().at(-1).details.operation, "classify-file");
  await controller.loadFiles([{ name: "batch.v", text: async () => "module top; endmodule" }]);
  assert.equal(log.entries().at(-1).details.operation, "import-batch");
  await windowTarget.listeners.paste({ clipboardData: { getData: () => "module top; endmodule" }, preventDefault() {} });
  assert.equal(log.entries().at(-1).details.operation, "paste-text");
  const count = log.size;
  const cancellation = Object.assign(new Error("cancelled"), { name: "AbortError" });
  await elements.netlistInput.listeners.change({ target: { files: [{ name: "cancel.v", text: async () => { throw cancellation; } }] } });
  assert.equal(log.size, count);
  let rejectOld;
  const old = elements.netlistInput.listeners.change({ target: { files: [{ name: "old.v", text: () => new Promise((_, reject) => { rejectOld = reject; }) }] } });
  await elements.netlistInput.listeners.change({ target: { files: [file] } });
  const currentCount = log.size;
  rejectOld(failure);
  await old;
  assert.equal(log.size, currentCount);
});

test("a failed Verilog file import records its original parse error once across input and Process Log boundaries", async () => {
  const logControl = () => ({ ...eventTarget(), hidden: true, value: "", checked: false,
    textContent: "", innerHTML: "", scrollTop: 0, scrollHeight: 0, setAttribute() {} });
  const logElements = Object.fromEntries(["toggleButton", "count", "controls", "levelFilter", "phaseFilter", "autoScroll",
    "copyButton", "exportButton", "clearButton", "list"].map(key => [key, logControl()]));
  const processLog = createProcessLogController({ elements: logElements, setStatus() {},
    copyText: async () => {}, downloadText() {} });
  const logProcess = (...entry) => processLog.append(...entry);
  const input = createInputController({ state: createAppState(DEFAULT_LAYOUT_POLICY), elements: {},
    services: { logProcess, setStatus() {} } });
  const quickInput = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    setStatus() {}, logProcess, loadText: input.loadQuickInputText });
  await quickInput.loadFiles([{ name: "broken.v", text: async () => "garbage" }], { operation: "import-file" });
  const errors = processLog.model.entries({ level: "error" });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].details.operation, "import.netlist");
  assert.equal(errors[0].details.code, "netlist.parse-failed");
  assert.equal(errors[0].details.fileName, "broken.v");
  assert.equal(errors[0].details.error.message, "No module declarations found");
  assert.match(errors[0].details.error.stack, /importSource/);
  assert.deepEqual(JSON.parse(processLog.model.toJsonLines().split("\n").find(row => JSON.parse(row).level === "error")), errors[0]);
  processLog.dispose();
});

test("standalone Level picker, explicit editor and clipboard share the attachment request", async () => {
  const elements = inputElements(), windowTarget = eventTarget(), loaded = [];
  createQuickInputController({ elements, windowTarget, schedule: run => run(), setStatus() {},
    loadText: (text, options) => loaded.push({ text, ...options }) });
  const simple = "a 3";
  const full = "point at_level\na 5";
  await elements.levelInput.listeners.change({ target: { files: [{ name: 'simple.txt', text: async () => simple }] } });
  elements.pasteLevelButton.listeners.click();
  assert.equal(elements.textTitle.textContent, "Paste levels");
  assert.equal(elements.textForm.querySelector("[data-text-submit]").textContent, "Apply levels");
  elements.textInput.value = simple;
  await elements.textForm.listeners.submit({preventDefault() {}});
  await windowTarget.listeners.paste({clipboardData:{getData: () => full},preventDefault() {}});
  assert.deepEqual(loaded.map(({kind,text}) => [kind,text]), [["level",simple],["level",simple],["level",full]]);
  assert.ok(loaded.every(entry => entry.request && entry.onFailureContext));
});

test("remote Level paste retains the original graph and diagnostic context for command log correlation", async () => {
  const elements = inputElements(), log = createProcessLog();
  const original = Object.assign(new Error("unknown point"), {code:"aig.level-unknown-point"});
  const controller = createQuickInputController({elements, windowTarget:eventTarget(), schedule:run => run(), setStatus() {},
    loadText(text, options) {
      options.onFailureContext({operation:"aig.level.import", graphId:"g7", fileName:options.label, line:2});
      throw original;
    },
    logProcess(level, phase, message, details, options) {
      assert.equal(options.onlyIfUnreported, true);
      log.append({level, phase, message, details});
    }
  });
  const run = (name, ...args) => controller.draftCommand({name, args, opts:{}});
  run("text open", "level");
  run("text set", "point at_level\nmissing 8");
  await assert.rejects(run("text submit"), error => error === original);
  const {details} = JSON.parse(log.toJsonLines());
  assert.equal(details.operation, "aig.level.import");
  assert.equal(details.fileName, "pasted Level");
  assert.equal(details.line, 2);
  assert.equal(details.graphId, "g7");
  assert.equal(details.error.stack, original.stack);
  assert.equal(elements.textDialog.open, true);
});

test("table detection reads beyond partial Level headers in a generic CSV or text file", async () => {
  const loaded = [];
  const controller = createQuickInputController({elements:inputElements(),windowTarget:eventTarget(),setStatus() {},
    loadText:(text,options) => loaded.push([options.kind,text])});
  const reports = [
    "#" + "x".repeat(65530) + "\nrt_level,point\n3,y",
    "point" + " ".repeat(65536) + "at_level\na 5"
  ];
  for (const text of reports) {
    for (const name of ["report.txt","report.csv"]) {
      const file = new Blob([text]);
      file.name = name;
      await controller.loadFiles([file]);
    }
  }
  assert.deepEqual(loaded, reports.flatMap(text => [["level",text],["level",text]]));
});

test("CI tables preserve all metadata through file, drop, clipboard and explicit Level paste", async () => {
  const elements = inputElements(), windowTarget = eventTarget(), loaded = [];
  const controller = createQuickInputController({elements,windowTarget,setStatus() {},schedule:run=>run(),
    loadText:(text,options) => loaded.push({text,...options})});
  const text = 'ci,oldCiLv,score,newCiLv,remark\nnode_30,2,1.20,5,"<tag>, quoted"';
  const file = {name:"ci.csv",text:async()=>text};
  await elements.netlistInput.listeners.change({target:{files:[file]}});
  windowTarget.listeners.drop({dataTransfer:{files:[file]},preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  await windowTarget.listeners.paste({clipboardData:{getData:()=>text},preventDefault(){}});
  controller.openDialog("level");
  elements.textInput.value=text;
  await elements.textForm.listeners.submit({preventDefault(){}});
  assert.equal(loaded.length,4);
  assert.ok(loaded.every(row=>row.kind==="level" && row.text===text && row.request && row.onFailureContext));
});

test("CI classification completes large quoted or split headers without retaining a truncated table", async () => {
  const loaded = [];
  const controller = createQuickInputController({elements:inputElements(),windowTarget:eventTarget(),setStatus(){},
    loadText:(text,options)=>loaded.push([options.kind,text])});
  const reports = [
    '#'+ 'x'.repeat(65531)+'\n"ci",score,newCiLv\nx20,1.20,5',
    'ci,"'+ 'metadata,'.repeat(10000)+'end",newCiLv\nx20,value,5',
    'ci\t'+Array.from({length:10000},(_,i)=>'field'+i).join('\t')+'\tnewCiLv\nx20\tvalues',
    'ci'+ ' '.repeat(65536)+'newCiLv\nx20 5'
  ];
  for(const text of reports) for(const name of ["long.csv","long.tsv","long.txt"]) {
    const file = new Blob([text]); file.name=name;
    await controller.loadFiles([file]);
  }
  assert.deepEqual(loaded,reports.flatMap(text=>Array.from({length:3},()=>["level",text])));
});

test("generic CSV and TSV complete wrong CI headings before classification and preserve the prior attachment", async () => {
  const design = { name: "design.blif", text: ".model m\n.inputs x20\n.outputs x20\n.end" };
  const previous = importAigSource(design.text, { name: design.name, levelFile: { name: "good.level", text: "x20 2" } });
  let committed = previous, original;
  const log = createProcessLog(), routed = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(), setStatus() {},
    loadText(text, options) {
      routed.push(options.kind);
      assert.equal(options.kind, "level", "late newCiLv must not become a Timing report");
      const input = { ...design, levelFile: { name: options.label, text } };
      try { committed = importAigSource(input.text, { name: input.name, levelFile: input.levelFile }); }
      catch (error) {
        original = error;
        options.onFailureContext({ ...aigLevelFailureDetails(input, error), graphId: "g1" });
        throw error;
      }
    },
    logProcess(level, phase, message, details) { log.append({ level, phase, message, details }); }
  });
  for (const first of ["CI", "input"]) for (const [extension, separator] of [["csv", ","], ["tsv", "\t"]]) {
    const text = `${first}${separator}metadata_${"x".repeat(65536)}${separator}newCiLv\nx20${separator}text${separator}5`;
    const file = new Blob([text]); file.name = `bad_${first}.${extension}`;
    const slice = file.slice.bind(file), ranges = [];
    file.slice = (start, end) => { ranges.push([start, end]); return slice(start, end); };
    await controller.loadFiles([file]);
    assert.strictEqual(committed, previous);
    assert.equal(ranges.length, 2, "classification stops after the completed header");
    const details = log.entries().at(-1).details;
    assert.equal(details.code, "aig.level-header");
    assert.equal(details.operation, "aig.level.import");
    assert.equal(details.fileName, file.name);
    assert.equal(details.line, 1);
    assert.equal(details.column, 1);
    assert.equal(details.graphId, "g1");
    assert.equal(details.error.stack, original.stack);
    const exported = JSON.parse(log.toJsonLines().split("\n").at(-1)).details;
    assert.equal(exported.code, details.code);
    assert.equal(exported.error.stack, original.stack);
  }
  assert.deepEqual(routed, ["level", "level", "level", "level"]);
  assert.equal(log.size, 4);
});

test("large ordinary Timing files do not scan beyond their complete sampled first line", async () => {
  const loaded = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(), setStatus() {},
    loadText: (text, options) => loaded.push([options.kind, text]) });
  const text = "point,at,rt,slack\n" + "ci,0.3,0.4,0.1\n".repeat(10000);
  const file = new Blob([text]); file.name = "large_timing.csv";
  const slice = file.slice.bind(file), read = file.text.bind(file);
  let samples = 0, wholeReads = 0;
  file.slice = (start, end) => { samples++; assert.equal(start, 0); return slice(start, end); };
  file.text = () => { wholeReads++; return read(); };
  await controller.loadFiles([file]);
  assert.equal(samples, 1);
  assert.equal(wholeReads, 1, "the complete source is read once for the actual import");
  assert.deepEqual(loaded, [["timing", text]]);
});

test("CI classification stops at the source limit and superseded header reads cannot import", async () => {
  const log = createProcessLog(), loaded=[];
  const controller = createQuickInputController({elements:inputElements(),windowTarget:eventTarget(),setStatus(){},
    loadText:(text,options)=>loaded.push([options.kind,text]),
    logProcess:(level,phase,message,details)=>log.append({level,phase,message,details})});
  const limit=AIG_IMPORT_LIMITS.sourceCharacters;
  const oversized={name:"huge.csv",size:limit+65536,slice(start,end) {
    return new Blob([(start===0 ? 'ci,' : '').padEnd(end-start,'x')]);
  },text:()=>assert.fail("oversized header must fail before reading the whole source")};
  await controller.loadFiles([oversized]);
  assert.deepEqual(loaded,[]);
  assert.equal(log.entries()[0].details.error.code,"aig.level-limit");
  assert.equal(log.entries()[0].details.fileName,"huge.csv");
  let release,started;
  const ready=new Promise(resolve=>{started=resolve;});
  const delayed={name:"old.csv",size:131072,slice(start,end) {
    return start===0 ? new Blob(['input,'.padEnd(end-start,'x')]) : {text:()=>{
      started(); return new Promise(resolve=>{release=resolve;});
    }};
  }};
  const stale=controller.loadFiles([delayed]);
  await ready;
  await controller.loadFiles([{name:"new.level",text:async()=>"x20 2"}]);
  release(',newCiLv\nx20,old,5');
  await stale;
  assert.deepEqual(loaded,[["level","x20 2"]]);
  assert.equal(log.size,1,"superseded header reads do not emit failure logs");
});

test("CI parsing failures keep the source attachment and export original diagnostics even when logging fails", async () => {
  const elements=inputElements(), log=createProcessLog(), requests=createImportRequests();
  const source={name:"design.blif",text:".model m\n.inputs node_30\n.outputs node_30\n.end",levelFile:{name:"good.csv",text:"ci,newCiLv\nnode_30,2"}};
  let committed=source, original, sinkFails=false;
  const actions=createAigSourceActions({collection:{active:()=>"g1"},isActive:()=>true,readSource:()=>committed,
    currentView:()=>({}),beginImport:request=>request||requests.begin(),
    async open(_domain,input,_view,request,onFailureContext) {
      try { importAigSource(input.text,{name:input.name,levelFile:input.levelFile}); }
      catch(error) { original=error; onFailureContext({...aigLevelFailureDetails(input,error),graphId:"g1",requestId:"ci-request"}); throw error; }
      request.signal.throwIfAborted(); committed=input;
    }});
  const controller=createQuickInputController({elements,windowTarget:eventTarget(),importRequests:requests,getLevelTarget:()=>"g1",
    setStatus(){},schedule:run=>run(),loadText:(text,options)=>actions.imports.loadLevelText(text,options),
    logProcess(level,phase,message,details,options) {
      assert.equal(details.error,original);
      assert.equal(options.onlyIfUnreported,true);
      if(sinkFails) throw new Error("sink unavailable");
      log.append({level,phase,message,details});
    }});
  const command=(name,...args)=>controller.draftCommand({name,args,opts:{}});
  for(const text of ["ci,newCiLv\nmissing,5","ci,newCiLv\nnode_30,5\nnode_30,6","ci,newCiLv\nnode_30,1.5"]) {
    command("text open","level"); command("text set",text);
    await assert.rejects(command("text submit"),error=>error===original);
    assert.equal(committed,source);
    const details=log.entries().at(-1).details;
    assert.equal(details.operation,"aig.level.import");
    assert.equal(details.graphId,"g1");
    assert.equal(details.requestId,"ci-request");
    assert.equal(details.levelFileName,"pasted Level");
    assert.ok(details.line>=2 && details.column>=1);
    assert.equal(details.error.stack,original.stack);
    assert.match(details.code,/^aig\.level/);
  }
  await controller.loadFiles([{name:"missing.csv",text:async()=>"ci,score\nnode_30,1.20"}]);
  assert.equal(committed,source);
  assert.equal(log.entries().at(-1).details.operation,"aig.level.import");
  assert.equal(log.entries().at(-1).details.fileName,"missing.csv");
  assert.equal(log.entries().at(-1).details.code,"aig.level-header");
  assert.equal(log.entries().at(-1).details.line,1);
  assert.equal(log.toJsonLines().split("\n").length,4,"one entry per owning operation");
  sinkFails=true;
  command("text open","level");command("text set","ci,newCiLv\nmissing,8");
  await assert.rejects(command("text submit"),error=>error===original);
  assert.equal(committed,source);
  assert.equal(elements.textDialog.open,true);
  assert.equal(log.size,4);
});

test("a single design selected with a generic extension can place its module beyond the sample", async () => {
  const elements = inputElements(), loaded = [];
  createQuickInputController({elements, windowTarget:eventTarget(), setStatus() {}, loadText:text => loaded.push(text)});
  const text = '`timescale 1ns/1ps\n' + "// generated metadata\n".repeat(4000) + "module top; endmodule";
  const file = new Blob([text]); file.name = "design.txt";
  await elements.netlistInput.listeners.change({target:{files:[file]}});
  assert.deepEqual(loaded, [text]);
});

test("drop and multi-file classification handle split UTF-8 characters and late module headers", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), setStatus: message => statuses.push(message),
    loadText: (text, { label, kind }) => loaded.push({ text, label, kind }) });
  const start = "`timescale 1ns/1ps\n// ";
  const suffix = "芯片\nmodule top; endmodule";
  const endAtSample = 65536 - Buffer.byteLength(suffix);
  for (const offset of [endAtSample - 1, endAtSample, endAtSample + 1, 65527, 65531, 65535, 65536, 65537, 140000]) {
    const text = start.padEnd(offset) + suffix;
    const file = new File([text], "design.txt");
    const peer = new File(["module peer; endmodule"], "peer.v");
    await controller.loadFiles([file]);
    assert.deepEqual(loaded.pop(), { text, label: file.name, kind: "netlist" });
    const result = await controller.loadFiles([file, peer], { operation: "import-batch" });
    assert.deepEqual(loaded.splice(0).map(item => item.text), [text, "module peer; endmodule"]);
    assert.equal(result.counts.committed, 2);
    assert.match(statuses.at(-1), /Imported 2\/2/);
  }
});

test("late-header reads are sequential, cancellable and never retain the batch of generic files", async () => {
  const requests = createImportRequests(), reads = [], messages = [];
  const start = "`timescale 1ns/1ps\n" + "// generated metadata\n".repeat(4000);
  const controller = createQuickInputController({ elements: inputElements(), importRequests: requests,
    loadText: (_text, { label }) => reads.push("commit " + label), setStatus: value => messages.push(value) });
  const make = name => {
    const file = new File([start + "module top; endmodule"], name);
    file.text = () => { reads.push(name); return Blob.prototype.text.call(file); };
    return file;
  };
  await controller.loadFiles([make("one.txt"), make("two.txt")]);
  assert.deepEqual(reads, ["one.txt", "two.txt", "one.txt", "commit one.txt", "two.txt", "commit two.txt"]);
  const held = make("held.txt");
  let release;
  const started = new Promise(resolve => {
    held.text = () => new Promise(finish => { release = finish; resolve(); });
  });
  const pending = controller.loadFiles([held, make("skipped.txt")]);
  await started;
  messages.length = reads.length = 0;
  requests.begin();
  release(start + "module obsolete; endmodule");
  assert.equal((await pending).superseded, true);
  assert.deepEqual(reads, []);
  assert.deepEqual(messages, []);
});

test("Level file reads bound decoded text for standalone and paired inputs while preserving multibyte names", async () => {
  const elements = inputElements(), log = createProcessLog(), loaded = [];
  const controller = createQuickInputController({ elements, windowTarget:eventTarget(), setStatus() {},
    logProcess:(level,phase,message,details) => log.append({level,phase,message,details}),
    loadText: text => loaded.push(text) });
  const limit = AIG_IMPORT_LIMITS.sourceCharacters;
  const huge = {name:"g.level",size:3*limit+4,text:() => assert.fail("must reject before reading")};
  await elements.netlistInput.listeners.change({target:{files:[huge]}});
  await controller.loadFiles([{name:"g.blif",text:async () => ".model g"}, huge]);
  for (const name of ["g.csv", "g.txt"]) {
    const generic = {...huge, name, slice(start, end) {
      const prefix = start === 0 ? "#" : start === 65536 ? "\npoint at_level\na 3\n#" : "";
      return new Blob([prefix.padEnd(end-start, "x")]);
    }};
    await elements.netlistInput.listeners.change({target:{files:[generic]}});
  }
  const tooMany = new Blob([new Uint8Array(limit+1)]);
  tooMany.name = "inputs.level";
  tooMany.text = () => assert.fail("must decode in bounded chunks");
  await controller.loadFiles([tooMany]);
  assert.deepEqual(loaded, []);
  const failures = log.toJsonLines().split("\n").map(line => JSON.parse(line).details);
  assert.deepEqual(failures.map(row => row.error.code), Array(5).fill("aig.level-limit"));
  assert.equal(failures[1].operation, "aig.level.read");
  assert.equal(failures[1].levelFileName, "g.level");
  const unicode = "#"+"名".repeat(Math.ceil(limit/3))+"\npi 3";
  const valid = new Blob([unicode]); valid.name = "unicode.level";
  await controller.loadFiles([valid]);
  assert.equal(loaded.length, 1);
  assert.ok(loaded[0] === unicode);
});

test("main picker bundles a companion atomically, with Netlist timing first in mixed workspace batches", async () => {
  const elements = inputElements(), loaded = [];
  createQuickInputController({elements, windowTarget:eventTarget(), setStatus() {},
    loadText:(text, options) => loaded.push({text,...options})});
  const file = (name, text) => ({name, text:async () => text});
  const table = "# name\nslack_level,point\n-1,y";
  const csv = new Blob([table]);
  csv.name = "other.csv";
  await elements.netlistInput.listeners.change({target:{files:[
    file("g.dot","graph"), csv, file("design.timing","timing"), file("design.v","netlist")
  ]}});
  assert.deepEqual(loaded.map(item => item.kind), ["netlist","timing","aig"]);
  assert.deepEqual(loaded[2].levelFile, {name:"other.csv",text:table});
});

test("ambiguous attachments and failed reads retain the active graph and log the original error", async () => {
  const loaded = [], log = createProcessLog();
  const controller = createQuickInputController({elements:inputElements(), windowTarget:eventTarget(), setStatus() {},
    loadText:(text, options) => loaded.push(options.kind),
    logProcess:(level,phase,message,details) => log.append({level,phase,message,details})});
  const file = name => ({name,text:async () => "placeholder"});
  await controller.loadFiles([file("a.dot"), file("x.level"), file("b.blif")]);
  const error = new Error("unreadable attachment");
  await controller.loadFiles([file("a.dot"), {name:"x.level",text:async () => {throw error;}}]);
  await controller.loadFiles([{name:"unreadable.txt",text:async () => {throw error;}}, file("x.level")]);
  assert.deepEqual(loaded, []);
  const [ambiguous,read,unknown] = log.toJsonLines().split("\n").map(row => JSON.parse(row).details);
  assert.equal(ambiguous.operation, "pair-aig-level");
  assert.equal(ambiguous.error.code, "AMBIGUOUS_LEVEL_TARGET");
  assert.equal(ambiguous.fileName, "x.level");
  assert.equal(read.levelFileName, "x.level");
  assert.equal(read.fileName, "x.level");
  assert.equal(read.operation, "aig.level.read");
  assert.equal(read.error.stack, error.stack);
  assert.equal(unknown.fileName, "unreadable.txt");
});

test("supersession during a paired Level read cannot commit the obsolete AIG", async () => {
  const requests = createImportRequests(), loaded = [], messages = [];
  const controller = createQuickInputController({elements:inputElements(),windowTarget:eventTarget(),importRequests:requests,
    setStatus: message => messages.push(message),loadText:(text, {kind}) => loaded.push(kind)});
  let started, release;
  const reading = new Promise(resolve => { started = resolve; });
  const pending = controller.loadFiles([{name:"a.dot",text:async () => "source"},
    {name:"x.level",text:() => {started();return new Promise(resolve => {release=resolve;});}}]);
  await reading;
  requests.begin();
  release("a 3");
  await pending;
  assert.deepEqual(loaded, []);
  assert.deepEqual(messages, []);
});

test("a dropped text BLIF is recognized beyond a large mapping header or leading whitespace", async () => {
  const imports = [], failures = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (text, options) => imports.push([options.kind, text]), setStatus: (text) => failures.push(text) });
  // The first sample ends inside .model or before the first nonblank line.
  const sources = ["# n0 " + "x".repeat(65528), "\n".repeat(65536)].map((prefix) =>
    prefix + "\n.model top\n.inputs n0\n.outputs n0\n.end");
  for (const source of sources) {
    const file = new Blob([source]);
    file.name = "mapped.txt";
    await controller.loadFiles([file]);
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(imports, sources.map((source) => ["aig", source]));
});

test("pasted BLIF diagnostics retain the line numbers in the editable source", async () => {
  const elements = inputElements(), log = createProcessLog();
  createQuickInputController({ elements, windowTarget: eventTarget(), setStatus() {}, schedule: (fn) => fn(),
    loadText: (text) => importAigSource(text),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }) });
  elements.pasteAigButton.listeners.click();
  elements.textInput.value = "\n\n# a name\n.model m\n.inputs a\n.outputs y\n.names a y\nx 1\n.end";
  await elements.textForm.listeners.submit({ preventDefault() {} });
  const failure = JSON.parse(log.toJsonLines());
  assert.equal(failure.details.error.diagnostic.line, 8);
  assert.equal(failure.details.error.diagnostic.code, "blif.cover-value");
  assert.equal(elements.textDialog.open, true);
});

test("Liberty files load before designs, oversize files are rejected before reading, paste shares import", async () => {
  const loaded = [], statuses = [], windowTarget = eventTarget();
  const elements = inputElements();
  const controller = createQuickInputController({ elements, windowTarget,
    loadText: (text, options) => loaded.push({ text, ...options }), setStatus: (value) => statuses.push(value) });
  await controller.loadFiles([
    { name: "design.v", text: async () => "module top; endmodule" },
    { name: "demo.lib", text: async () => "library(demo){}" }
  ]);
  assert.deepEqual(loaded.map((item) => item.kind), ["liberty", "netlist"]);
  assert.ok(loaded[0].signal instanceof AbortSignal);
  await controller.loadFiles([{ name: "huge.lib", size: 65 * 1024 * 1024, text: () => { throw new Error("should not read"); } }]);
  assert.match(statuses.at(-1), /maxBytes/);
  let prevented = false;
  await windowTarget.listeners.paste({ clipboardData: { getData: () => "/* comment */library(pasted){}" },
    preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.equal(loaded.at(-1).kind, "liberty");
  assert.equal(loaded.at(-1).label, "pasted Liberty");
});

test("quick input controller orders dropped design, timing and Golden inputs", async () => {
  const loaded = [];
  const controller = createQuickInputController({
    elements: inputElements(), windowTarget: eventTarget(),
    loadText: async (text, options) => {
      loaded.push([`${text}:start`, options.kind]);
      await Promise.resolve();
      loaded.push([`${text}:end`, options.kind]);
    },
    setStatus() {}, schedule: (task) => task()
  });
  await controller.loadFiles([
    { name: "view.json", text: async () => "{}" },
    { name: "timing.log", text: async () => "inst <u1>" },
    { name: "design.v", text: async () => "module top; endmodule" }
  ]);
  assert.deepEqual(loaded.map((entry) => entry[1]), ["netlist", "netlist", "timing", "timing", "golden", "golden"]);
  assert.deepEqual(loaded.map((entry) => entry[0].split(":").at(-1)), ["start", "end", "start", "end", "start", "end"]);
});

test("file input ignores an older read that finishes after the latest selection", async () => {
  const elements = inputElements();
  const loaded = [];
  let releaseOld;
  createQuickInputController({ elements, windowTarget: eventTarget(),
    loadText: (text) => loaded.push(text), setStatus() {}, schedule: (task) => task() });
  const oldInput = { files: [{ name: "old.v", text: () => new Promise((resolve) => { releaseOld = resolve; }) }], value: "old" };
  const newInput = { files: [{ name: "new.v", text: async () => "module new; endmodule" }], value: "new" };
  const oldLoad = elements.netlistInput.listeners.change({ target: oldInput });
  await Promise.resolve();
  await elements.netlistInput.listeners.change({ target: newInput });
  releaseOld("module old; endmodule");
  await oldLoad;
  assert.deepEqual(loaded, ["module new; endmodule"]);
});

test("an external domain import invalidates pending picker, drop and clipboard-file reads", async () => {
  for (const ingress of ["picker", "drop", "clipboard"]) {
    const elements = inputElements(), windowTarget = eventTarget(), importRequests = createImportRequests();
    const loaded = [], statuses = [];
    const controller = createQuickInputController({ elements, windowTarget, importRequests,
      loadText: (text) => loaded.push(text), setStatus: (message) => statuses.push(message) });
    let release;
    const file = { name: "older.v", text: () => new Promise((resolve) => { release = resolve; }) };
    const pending = ingress === "picker"
      ? elements.netlistInput.listeners.change({ target: { files: [file] } })
      : ingress === "drop" ? controller.loadFiles([file])
        : windowTarget.listeners.paste({ clipboardData: { files: [file] }, preventDefault() {} });
    assert.equal(typeof release, "function", ingress);
    const current = importRequests.begin();
    release("module older; endmodule");
    await pending;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(loaded, [], `${ingress} cannot replace the newer domain`);
    assert.deepEqual(statuses, []);
    assert.equal(current.isCurrent(), true);
  }
});

test("every document input invalidates an external domain request at intent, before file reading", async () => {
  for (const ingress of ["picker", "drop", "clipboard-files", "clipboard-text", "dialog"]) {
    const elements = inputElements(), windowTarget = eventTarget(), importRequests = createImportRequests();
    const loaded = [];
    const controller = createQuickInputController({ elements, windowTarget, importRequests,
      loadText: (text) => loaded.push(text), setStatus() {}, schedule: (task) => task() });
    const previous = importRequests.begin();
    let release;
    const file = { name: "latest.v", text: () => new Promise((resolve) => { release = resolve; }) };
    const source = "module latest; endmodule";
    let pending;
    if (ingress === "picker") pending = elements.netlistInput.listeners.change({ target: { files: [file] } });
    else if (ingress === "drop") pending = controller.loadFiles([file]);
    else if (ingress === "clipboard-files") pending = windowTarget.listeners.paste({ clipboardData: { files: [file] }, preventDefault() {} });
    else if (ingress === "clipboard-text") pending = windowTarget.listeners.paste({ clipboardData: { getData: () => source }, preventDefault() {} });
    else {
      elements.textInput.value = source;
      pending = elements.textForm.listeners.submit({ preventDefault() {} });
    }
    assert.equal(previous.signal.aborted, true, ingress);
    assert.equal(previous.isCurrent(), false, ingress);
    release?.(source);
    await pending;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(loaded, [source], ingress);
  }
});

test("replacing an in-flight import suppresses obsolete failures and aborts Liberty work", async () => {
  const elements = inputElements(), importRequests = createImportRequests();
  const statuses = [];
  let rejectLoad, librarySignal;
  createQuickInputController({ elements, windowTarget: eventTarget(), importRequests,
    loadText: (_text, options) => {
      librarySignal = options.signal;
      return new Promise((_, reject) => { rejectLoad = reject; });
    }, setStatus: (message) => statuses.push(message) });
  const pending = elements.libertyInput.listeners.change({ target: { files: [{ name: "older.lib", text: async () => "library(old){}" }] } });
  await Promise.resolve();
  importRequests.begin();
  assert.equal(librarySignal.aborted, true);
  rejectLoad(new Error("obsolete import failed"));
  await pending;
  assert.deepEqual(statuses, []);
});

test("mixed dropped files classify timing JSON before sorting dependencies", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (text, options) => loaded.push([options.kind, text]), setStatus: (message) => statuses.push(message) });
  const timing = JSON.stringify({ points: { "u/Y": [1, 2, 1] } });
  await controller.loadFiles([
    { name: "view.json", text: async () => '{"kind":"netlist-layout-golden"}' },
    { name: "timing.JSON", text: async () => timing },
    { name: "design.v", text: async () => "module top; endmodule" },
    { name: "cells.lib", text: async () => "library(cells){}" }
  ]);
  assert.deepEqual(loaded.map(([kind]) => kind), ["liberty", "netlist", "timing", "golden"]);
  assert.equal(loaded[2][1], timing);
  assert.deepEqual(statuses, ["Imported 4/4"]);
});

test("a domain transition can prepare the netlist before applying its batch attachments", async () => {
  const loaded = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    getInputPriority: (kind) => kind === "netlist" ? -2 : getQuickInputPriority(kind),
    loadText: (_text, options) => loaded.push(options.kind), setStatus() {} });
  await controller.loadFiles([
    { name: "cells.lib", text: async () => "library(cells){}" },
    { name: "design.v", text: async () => "module top; endmodule" },
    { name: "timing.rpt", text: async () => "point at rt slack\nu/Y 1 2 1" },
    { name: "saved.json", text: async () => "{}" }
  ]);
  assert.deepEqual(loaded, ["netlist", "liberty", "timing", "golden"]);
});

test("JSON file classification reads past the sniffing prefix for known and unknown extensions", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (text, options) => loaded.push([options.kind, text]), setStatus: (message) => statuses.push(message) });
  const timing = JSON.stringify({ metadata: "x".repeat(70000), modules: { top: { points: { "u/Y": [1, 2, 1] } } } });
  for (const [name, source] of [["timing.json", timing], ["timing.data", timing], ["whitespace.json", " ".repeat(70000) + timing]]) {
    // Blob.slice/text exercise the same prefix/full-text boundary as browser Files.
    const file = new Blob([source]);
    file.name = name;
    await controller.loadFiles([file]);
    assert.deepEqual(loaded.at(-1), ["timing", source]);
  }
  assert.equal(loaded.length, 3);
  assert.deepEqual(statuses, []);
});

test("invalid JSON is reported during classification without preventing a valid design load", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (text, options) => loaded.push(options.kind), setStatus: (message) => statuses.push(message) });
  await controller.loadFiles([
    { name: "broken.json", text: async () => '{"points": {}' },
    { name: "design.v", text: async () => "module top; endmodule" }
  ]);
  assert.deepEqual(loaded, ["netlist"]);
  assert.match(statuses[0], /Load failed broken\.json:/);
});

test("a newer batch cancels a pending complete JSON classification read", async () => {
  const loaded = [], statuses = [];
  let releaseRead;
  let startedRead;
  const readStarted = new Promise((resolve) => { startedRead = resolve; });
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (text, options) => loaded.push(options.label), setStatus: (message) => statuses.push(message) });
  const oldLoad = controller.loadFiles([{
    name: "old.json",
    slice: () => ({ text: async () => '{"points":' }),
    text: () => { startedRead(); return new Promise((resolve) => { releaseRead = resolve; }); }
  }]);
  await readStarted;
  await controller.loadFiles([{ name: "new.v", text: async () => "module newer; endmodule" }]);
  releaseRead('{"points":{}}');
  await oldLoad;
  assert.deepEqual(loaded, ["new.v"]);
  assert.deepEqual(statuses, []);
});

test("batch file loading never reads multiple complete files concurrently", async () => {
  let active = 0;
  let maximum = 0;
  const makeFile = (name, text) => ({ name, async text() {
    active += 1; maximum = Math.max(maximum, active);
    await Promise.resolve();
    active -= 1; return text;
  } });
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: async () => {}, setStatus() {}, schedule: (task) => task() });
  await controller.loadFiles([
    makeFile("a.v", "module a; endmodule"), makeFile("b.log", "inst <u>"), makeFile("c.json", "{}")
  ]);
  assert.equal(maximum, 1);
});

test("unknown-extension files use a prefix only for classification and import the complete text", async () => {
  const prefix = "module top;\n" + "wire a;\n".repeat(9000);
  const complete = `${prefix}endmodule`;
  let loaded;
  const file = {
    name: "design.unknown", text: async () => complete,
    slice: () => ({ text: async () => prefix.slice(0, 65536) })
  };
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (text) => { loaded = text; }, setStatus() {}, schedule: (task) => task() });
  await controller.loadFiles([file]);
  assert.equal(loaded, complete);
});

test("batch loading continues to a later valid netlist before applying dependent inputs", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: async (text) => { if (text === "bad") throw new Error("invalid"); loaded.push(text); },
    setStatus: (message) => statuses.push(message), schedule: (task) => task() });
  await controller.loadFiles([
    { name: "bad.v", text: async () => "bad" },
    { name: "good.v", text: async () => "module good; endmodule" },
    { name: "good.log", text: async () => "inst <u>" }
  ]);
  assert.deepEqual(loaded, ["module good; endmodule", "inst <u>"]);
  assert.match(statuses[0], /bad\.v: invalid/);
});

test("batch loading keeps a successful design available after a later netlist fails", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: async (text) => { if (text === "bad") throw new Error("invalid"); loaded.push(text); },
    setStatus: (message) => statuses.push(message), schedule: (task) => task() });
  await controller.loadFiles([
    { name: "good.v", text: async () => "module good; endmodule" },
    { name: "bad.v", text: async () => "bad" },
    { name: "good.log", text: async () => "inst <u>" }
  ]);
  assert.deepEqual(loaded, ["module good; endmodule", "inst <u>"]);
  assert.match(statuses[0], /bad\.v: invalid/);
  assert.equal(statuses.some((message) => message.startsWith("Skipped")), false);
});

test("batch receipts preserve input order, partial commits and one failure per invalid file", async () => {
  const good = new File(["module good; endmodule"], "good.v"), bad = new File(["invalid"], "bad.v");
  const unknown = new File(["invalid".repeat(12000)], "bad.txt"), timing = new File(["point at rt"], "good.rpt");
  for (const order of [[bad, good], [good, bad], [bad, unknown]]) {
    const messages = [], errors = [], loads = [];
    let disposed = 0;
    const batch = { dispose: () => disposed++ };
    const controller = createQuickInputController({ elements: inputElements(), setStatus: value => messages.push(value),
      logProcess: (level, phase, message, details) => errors.push(details), createNetlistImportBatch: () => batch,
      loadText: (text, { label, netlistBatch }) => {
        assert.equal(disposed, 0);
        assert.equal(netlistBatch, label === timing.name ? undefined : batch);
        if (text === "invalid") throw new Error("wrong input");
        loads.push(label);
      } });
    const files = [timing, ...order];
    const result = await controller.loadFiles(files, { append: true });
    const success = order.includes(good);
    assert.equal(disposed, 1);
    assert.deepEqual(loads, success ? ["good.v", "good.rpt"] : []);
    assert.deepEqual(result.files.map(item => item.name), files.map(file => file.name));
    assert.deepEqual(result.files.map(item => item.status), [success ? "committed" : "skipped",
      ...order.map(file => file === good ? "committed" : "failed")]);
    assert.deepEqual(result.counts, { committed: success ? 2 : 0, failed: success ? 1 : 2, skipped: success ? 0 : 1, cancelled: 0 });
    assert.equal(errors.length, result.counts.failed);
    assert.equal(result.partial, true);
    assert.match(messages.at(-1), success ? /Imported 2\/3.*1 failed/ : /Imported 0\/3.*2 failed.*1 skipped/);
    assert.match(messages.at(-1), /bad\./);
  }
});

test("cancelled batch retains prior commits and does not publish a superseded receipt", async () => {
  for (const mode of ["cancel", "abort", "replace"]) {
    const messages = [], errors = [], loads = [];
    const controller = createQuickInputController({ elements: inputElements(), setStatus: value => messages.push(value),
      logProcess: (...args) => errors.push(args), async loadText(_text, { label, request }) {
        if (label === "hold.v") {
          if (mode === "abort") throw new DOMException("Stop", "AbortError");
          if (mode === "cancel") request.cancel();
          else await controller.loadFiles([new File(["new"], "new.v")]);
          throw Error("late rejection");
        }
        loads.push(label);
      } });
    const result = await controller.loadFiles(["first.v", "hold.v", "last.v"].map(name => new File(["..."], name)));
    assert.deepEqual(loads, mode === "replace" ? ["first.v", "new.v"] : ["first.v"]);
    assert.deepEqual(result.counts, { committed: 1, failed: 0, skipped: 0, cancelled: 2 });
    assert.equal(result.superseded, mode === "replace");
    if (result.superseded) assert.deepEqual(messages, []);
    else assert.match(messages.at(-1), /Imported 1\/3.*2 cancelled/);
    assert.deepEqual(errors, []);
  }
});

test("batch receipts count both members of a pair and never report rejected attachments as committed", async () => {
  const controller = createQuickInputController({ elements: inputElements(), setStatus() {},
    logProcess() { throw Error("log unavailable"); },
    loadText: (_text, { kind, levelFile }) => {
      if (kind === "liberty") return null;
      if (levelFile?.name === "bad.level") throw Object.assign(Error("bad level"), { code: "aig.level-header" });
    } });
  const run = async (...names) => (await controller.loadFiles(names.map(name => new File(["..."], name))))
    .files.map(item => item.status);
  assert.deepEqual(await run("a.level", "a.blif"), ["committed", "committed"]);
  assert.deepEqual(await run("a.blif", "bad.level"), ["skipped", "failed"]);
  assert.deepEqual(await run("a.blif", "bad.level", "b.blif"), ["skipped", "failed", "skipped"]);
  assert.deepEqual(await run("bad.txt", "a.level"), ["failed", "skipped"]);
  assert.deepEqual(await run("a.lib", "b.lib", "a.v"), ["failed", "failed", "skipped"]);
  assert.deepEqual(await run("a.lib", "a.blif"), ["skipped", "committed"]);
});

test("a different foreground activity supersedes a pending batch without a cancellation message", async () => {
  const activity = createWorkbenchActivity({ delayMs: 0 }), messages = [];
  const controller = createQuickInputController({ elements: inputElements(), importRequests: createImportRequests(activity),
    loadText() { activity.begin({ operation: "view.single" }); }, setStatus: message => messages.push(message) });
  const result = await controller.loadFiles(["a.v", "b.v"].map(name => new File(["..."], name)));
  assert.equal(result.superseded, true);
  assert.deepEqual(messages, []);
  activity.dispose();
});

test("misidentified or failed AIG batches never send Timing or Golden to the previous Netlist", async () => {
  const attached = [];
  const controller = createQuickInputController({ elements: inputElements(), setStatus() {},
    loadText(_text, { kind }) {
      if (kind === "aig") throw Error("failed AIG");
      attached.push(kind);
    } });
  const attachments = [new File(["point at rt"], "a.rpt"), new File(["{}"], "a.json")];
  for (const name of ["main.txt", "main.blif"]) {
    const result = await controller.loadFiles([new File(["???"], name), ...attachments]);
    assert.deepEqual(result.files.map(item => item.status), ["failed", "skipped", "skipped"]);
  }
  assert.deepEqual(attached, []);
  await controller.loadFiles(attachments);
  assert.deepEqual(attached, ["timing", "golden"]);
});

test("batch loading skips timing and Golden when every netlist failed", async () => {
  const loaded = [], statuses = [];
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: async (text) => { if (text === "bad") throw new Error("invalid"); loaded.push(text); },
    setStatus: (message) => statuses.push(message), schedule: (task) => task() });
  await controller.loadFiles([
    { name: "bad.v", text: async () => "bad" },
    { name: "timing.log", text: async () => "inst <u>" },
    { name: "view.json", text: async () => "{}" }
  ]);
  assert.deepEqual(loaded, []);
  assert.equal(statuses.filter((message) => message.startsWith("Skipped")).length, 2);
});

test("unreadable generic design prevents attaching Timing to the old graph while an independent AIG opens", async () => {
  const loaded = [], statuses = [], log = createProcessLog();
  const controller = createQuickInputController({ elements: inputElements(), windowTarget: eventTarget(),
    loadText: (_text, options) => loaded.push(options.label), setStatus: message => statuses.push(message),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }) });
  const failure = new Error("unreadable design");
  await controller.loadFiles([
    { name: "new.txt", text: async () => { throw failure; } },
    { name: "new.timing", text: async () => "point at rt slack\na 2 3 1" },
    { name: "independent.blif", text: async () => ".model g\n.inputs a\n.outputs a\n.end" }
  ]);
  assert.deepEqual(loaded, ["independent.blif"]);
  assert.ok(statuses.some(message => message.includes("Skipped new.timing")));
  assert.equal(log.size, 1);
  assert.equal(log.entries()[0].details.error.stack, failure.stack);
});

test("paste dialog validates empty text and waits for the load before closing", async () => {
  const elements = inputElements();
  const statuses = [];
  const loaded = [];
  const controller = createQuickInputController({
    elements, windowTarget: eventTarget(), loadText: (...args) => loaded.push(args),
    setStatus: (message) => statuses.push(message), schedule: (task) => task()
  });
  controller.openDialog("timing");
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.match(statuses[0], /timing text is empty/);
  elements.textInput.value = "inst <u1>";
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.equal(loaded[0][1].kind, "timing");
  assert.equal(elements.textDialog.open, false);
});

test("paste dialog stays open and reports asynchronous load failures", async () => {
  const elements = inputElements();
  const statuses = [];
  createQuickInputController({
    elements,
    windowTarget: eventTarget(),
    loadText: async () => { throw new Error("invalid timing"); },
    setStatus: (message) => statuses.push(message),
    schedule: (task) => task()
  });
  elements.textDialog.open = true;
  elements.textInput.value = "inst <u1>";
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.equal(elements.textDialog.open, true);
  assert.match(statuses.at(-1), /invalid timing/);
});

test("an obsolete dialog submission cannot close a newly opened dialog", async () => {
  const elements = inputElements();
  let finish;
  createQuickInputController({ elements, windowTarget: eventTarget(),
    loadText: () => new Promise((resolve) => { finish = resolve; }), setStatus() {}, schedule: (task) => task() });
  elements.textDialog.open = true;
  elements.textInput.value = "module old; endmodule";
  const pending = elements.textForm.listeners.submit({ preventDefault() {} });
  elements.closeTextButton.listeners.click();
  elements.pasteNetlistButton.listeners.click();
  finish();
  await pending;
  assert.equal(elements.textDialog.open, true);
});

test("paste dialog shows progress and prevents repeated submissions until completion", async () => {
  const elements = inputElements(), calls = [];
  let finish;
  const controller = createQuickInputController({ elements, windowTarget: eventTarget(), setStatus() {}, schedule: (run) => run(),
    loadText: (text, options) => { calls.push({ text, options }); return new Promise((resolve) => { finish = resolve; }); } });
  controller.openDialog("aig");
  elements.textInput.value = ".model m\n.inputs a\n.outputs a\n.end";
  const pending = elements.textForm.listeners.submit({ preventDefault() {} });
  const submit = elements.textForm.querySelector("[data-text-submit]");
  const status = elements.textForm.querySelector("[data-text-status]");
  assert.equal(submit.disabled, true);
  assert.equal(submit.textContent, "Drawing…");
  assert.equal(elements.textInput.disabled, true);
  assert.equal(elements.textForm.querySelector("[data-bulk-text-clear]").disabled, true);
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Parsing and laying out/);
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options.presentationPolicy, { viewStyle: "abc" });
  finish();
  await pending;
  assert.equal(elements.textDialog.open, false);
  assert.equal(submit.disabled, false);
  assert.equal(elements.textInput.disabled, false);
  assert.equal(status.hidden, true);
  assert.equal(calls[0].options.request.signal.aborted, false, "success must not cancel the committed workspace");
});

test("the File Search-first default does not overwrite the last explicit paste choice", () => {
  const elements = inputElements();
  elements.aigSearchFirstInput = { checked: false };
  const controller = createQuickInputController({ elements, windowTarget: eventTarget(), schedule: (run) => run() });
  const view = elements.textForm.querySelector("[data-aig-input-view]");
  controller.openDialog("aig");
  view.value = "standard";
  view.listeners.change();
  controller.closeDialog();
  elements.aigSearchFirstInput.checked = true;
  controller.openDialog("aig");
  assert.equal(view.value, "search-first");
  controller.closeDialog();
  elements.aigSearchFirstInput.checked = false;
  controller.openDialog("aig");
  assert.equal(view.value, "standard");
});

test("an AIG timeout is visible in the dialog and permits Logic View retry with the same source", async () => {
  const elements = inputElements(), policies = [];
  const controller = createQuickInputController({ elements, windowTarget: eventTarget(), setStatus() {}, schedule: (run) => run(),
    loadText: async (text, options) => {
      policies.push(options.presentationPolicy);
      if (policies.length === 1) throw Object.assign(new Error("Graphviz exceeded 20000 ms"), { name: "TimeoutError" });
      assert.equal(text, elements.textInput.value);
    } });
  controller.openDialog("aig");
  elements.textInput.value = ".model m\n.inputs a\n.outputs a\n.end";
  const view = elements.textForm.querySelector("[data-aig-input-view]");
  view.value = "standard";
  await elements.textForm.listeners.submit({ preventDefault() {} });
  const status = elements.textForm.querySelector("[data-text-status]");
  assert.equal(elements.textDialog.open, true);
  assert.equal(view.disabled, false);
  assert.equal(view.value, "standard");
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Graphviz exceeded 20000 ms.*Logic View/);
  view.value = "abc";
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.deepEqual(policies, [{ viewStyle: "standard" }, { viewStyle: "abc" }]);
  assert.equal(elements.textDialog.open, false);
  controller.openDialog("timing");
  assert.equal(elements.textForm.querySelector("[data-aig-input-options]").hidden, true);
});

test("closing a busy paste dialog aborts its request without letting stale results alter a new submission", async () => {
  for (const dismissal of ["cancel-button", "close-button", "escape", "native-close"]) {
    const elements = inputElements(), requests = [], complete = [], statuses = [];
    const controller = createQuickInputController({ elements, windowTarget: eventTarget(), setStatus: (value) => statuses.push(value),
      schedule: (run) => run(), loadText: (_text, { request }) => {
        requests.push(request); return new Promise((resolve, reject) => complete.push({ resolve, reject }));
      } });
    controller.openDialog("aig");
    elements.textInput.value = ".model m\n.inputs a\n.outputs a\n.end";
    const old = elements.textForm.listeners.submit({ preventDefault() {} });
    if (dismissal === "cancel-button") elements.cancelTextButton.listeners.click();
    else if (dismissal === "close-button") elements.closeTextButton.listeners.click();
    else if (dismissal === "escape") elements.textDialog.listeners.cancel({ preventDefault() {} });
    else { elements.textDialog.close(); elements.textDialog.listeners.close(); }
    assert.equal(requests[0].signal.aborted, true, dismissal);
    assert.equal(elements.textDialog.open, false, dismissal);
    assert.equal(elements.textInput.disabled, false, dismissal);
    controller.openDialog("aig");
    const current = elements.textForm.listeners.submit({ preventDefault() {} });
    complete[0].reject(new Error("obsolete failure"));
    await old;
    assert.equal(elements.textDialog.open, true, dismissal);
    assert.equal(elements.textForm.querySelector("[data-text-submit]").disabled, true, dismissal);
    assert.match(elements.textForm.querySelector("[data-text-status]").textContent, /Parsing and laying out/);
    assert.ok(!statuses.some((value) => value.includes("obsolete failure")));
    complete[1].resolve();
    await current;
    assert.equal(elements.textDialog.open, false, dismissal);
  }
});

test("a late import error cannot fail the cancelled text command or change the replacement draft", async () => {
  let reject;
  const elements = inputElements(), logs = [];
  const controller = createQuickInputController({elements,windowTarget:eventTarget(),setStatus(){},logProcess:(...row) => logs.push(row),
    schedule:run => run(), loadText:() => new Promise((_, fail) => {reject = fail;})});
  const run = (name,...args) => controller.draftCommand({name,args,opts:{}});
  run("text open","aig");
  run("text set","old source");
  const submitted = run("text submit");
  run("text cancel");
  run("text open","netlist");
  run("text set","new source");
  reject(new Error("obsolete provider failure"));
  await assert.rejects(submitted,{name:"AbortError"});
  assert.equal(elements.textDialog.open,true);
  assert.equal(elements.textInput.value,"new source");
  assert.deepEqual(logs,[]);
});

test("external import cancellation restores paste controls before the stale load settles", async () => {
  const elements = inputElements(), importRequests = createImportRequests();
  let finish;
  const controller = createQuickInputController({ elements, importRequests, windowTarget: eventTarget(), setStatus() {},
    schedule: (run) => run(), loadText: () => new Promise((resolve) => { finish = resolve; }) });
  controller.openDialog("aig");
  elements.textInput.value = "source";
  const pending = elements.textForm.listeners.submit({ preventDefault() {} });
  importRequests.begin();
  assert.equal(elements.textForm.querySelector("[data-text-submit]").disabled, false);
  assert.match(elements.textForm.querySelector("[data-text-status]").textContent, /Cancelled/);
  finish();
  await pending;
  assert.equal(elements.textDialog.open, true);
});

test("editable target detection is DOM-constructor independent", () => {
  assert.equal(isEditableInputTarget({ closest: () => ({}) }), true);
  assert.equal(isEditableInputTarget({ closest: () => null }), false);
  assert.equal(isEditableInputTarget(null), false);
});

test("paste dialog submits the original bulk source rather than its visible preview", async () => {
  const elements = inputElements();
  let loaded;
  createQuickInputController({ elements, windowTarget: eventTarget(),
    loadText: (text) => { loaded = text; }, setStatus() {}, schedule: (task) => task() });
  const source = "// comment\n".repeat(30000) + "module last_module; endmodule";
  elements.textInput.listeners.paste({
    clipboardData: { types: ["text/plain"], getData: () => source }, preventDefault() {}
  });
  assert.ok(elements.textInput.value.length < source.length);
  await elements.textForm.listeners.submit({ preventDefault() {} });
  assert.equal(loaded, source);
});
