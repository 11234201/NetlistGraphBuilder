import {readFile} from "node:fs/promises";
import {randomUUID, createHash} from "node:crypto";
import {resolve, dirname, basename} from "node:path";
import {failure} from "./workbench_files.mjs";
import {createWorkbenchEvents} from "./workbench_events.mjs";
import {createLibertyIrPool, libraryInputError} from "./liberty_ir_job.mjs";
import {closeRestore, createInputRestore, netlistLimits, rememberSources} from "./workbench_restore.mjs";

export const catalogue =
    JSON.parse(await readFile(new URL("../src/contracts/workbench_commands.json", import.meta.url)));
const definitions = new Map(catalogue.commands.map(row => [row.name, row]));
const inputCommands = new Set(catalogue.commands.filter(row => row.inputStart !== undefined).map(row => row.name));
export const optionValueCount = arg => arg.startsWith("--") && Object.hasOwn(catalogue.optionArity,arg.slice(2)) ? catalogue.optionArity[arg.slice(2)] : 0;
const globalOptions = new Set(["page","side","request-id","timeout","async","json"]);
const navigation = (row, opts) => row.supersedeable &&
    (row.name !== "path apply" || Boolean(opts.from || opts.to || opts.through));

export function parseCommand(argv) {
  if (!Array.isArray(argv) || argv.length > 150 || argv.some(value => typeof value !== "string"))
    throw failure("INVALID_ARGUMENT", "Invalid argument list");
  const words = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (!word.startsWith("--")) {
      words.push(word);
      continue;
    }
    const key = word.slice(2);
    if (!Object.hasOwn(catalogue.optionArity, key) || Object.hasOwn(opts, key))
      throw failure("INVALID_ARGUMENT", "Unknown or repeated option");
    const arity = catalogue.optionArity[key];
    const values = argv.slice(i + 1, i + 1 + arity);
    if (values.length !== arity || (key !== "filter" && values.includes("")))
      throw failure("INVALID_ARGUMENT", "Expected a value for --" + key);
    opts[key] = arity === 0 ? true : arity === 1 ? values[0] : values;
    i += arity;
  }
  if (!words.length) throw failure("INVALID_ARGUMENT", "Command required");
  const first = words.shift();
  const name = Object.hasOwn(catalogue.aliases, first) ? catalogue.aliases[first] :
      definitions.has(first) ? first : first + " " + (words.shift() || "");
  const def = definitions.get(name);
  if (!def || def.capability !== "v1") throw failure("UNAVAILABLE", "Unavailable command " + name);
  if (opts.side && !["A","B"].includes(opts.side)) throw failure("INVALID_ARGUMENT", "Expected side A or B");
  if (opts.side && !def.compareSide && !(name === "commands" && opts.available))
    throw failure("INVALID_SIDE", "This command does not target a Compare side");
  const invalid = () => { throw failure("INVALID_ARGUMENT", def.syntax); };
  if (name === "path apply" && opts.local && opts["cross-hierarchy"]) invalid();
  if (opts.deferred || opts.supersede) {
    if (!navigation(def, opts)) invalid();
    if (argv.reduce((size, arg) => size + Buffer.byteLength(arg), 0) > catalogue.navigation.maxBytes)
      throw failure("REQUEST_LIMIT", "Navigation request too large");
    if (opts.deferred) opts.async = true;
  }
  for (const key of Object.keys(opts))
    if (!globalOptions.has(key) && !["supersede","deferred"].includes(key) && !def.options?.includes(key)) invalid();
  if (opts.timeout && !/^[1-9]\d{0,7}$/.test(opts.timeout) ||
      opts["page-number"] && !/^[1-9]\d{0,6}$/.test(opts["page-number"])) invalid();
  if (opts.view && !["logic","standard","search-first"].includes(opts.view) ||
      opts["on-conflict"] && !["abort","replace"].includes(opts["on-conflict"])) invalid();
  if (opts.text !== undefined) {
    if (words.length !== def.inputStart || Buffer.byteLength(opts.text) > 16 * 1024 * 1024) invalid();
    words.push(opts.name || "pasted input");
  }
  if (opts.out || opts.download) {
    if (words.length || opts.out && opts.download) invalid();
    words.push(opts.out || "download");
  }
  if (def.alternative && opts[def.alternative]) {
    if (words.length) invalid();
  } else if (words.length < def.arguments[0] || words.length > def.arguments[1]) invalid();
  if (name !== "fs complete" && name !== "text set" && words.some(word => word === "")) invalid();
  for (const [index, choices] of Object.entries(def.enums || {}))
    if (words[index] !== undefined && !choices.includes(words[index])) invalid();
  return {name, args:words, opts};
}
export function errorInfo(error) {
  return {
    code: error.code || "COMMAND_FAILED",
    message: error.message,
    ...(error.inputDiagnostic && {inputDiagnostic:error.inputDiagnostic}),
    ...(error.candidates && {candidates: error.candidates}),
    ...(error.files && {files: error.files})
  };
}
export function createBroker({files, log, libertyIr = false, startupIr}) {
  const attachLibrary = libertyIr && createLibertyIrPool();
  const restore = createInputRestore(files, attachLibrary, catalogue.inputTransfer, recordInputFailure);
  const pair = randomUUID(), pages = new Map(), jobs = new Map(), expired = new Set();
  let serial = 0, waiting = 0, stopping = false, eventsVersion = 0;
  let onLeave, pendingIntent;
  const events = createWorkbenchEvents({token:pair, log, onChange() {
    eventsVersion++;
    for (const page of pages.values()) notifyPage(page);
  }});
  const active = p => p.online && Date.now() - p.seen < 45000;
  const describe = p => ({id: p.id, name: p.name, online: active(p), ...p.context});
  const done = (result, page = null) => ({version:1,protocolVersion:1,status:"committed",page,pageId:page,result});
  function validatePageName(name, current) {
    if (!name || /^p[0-9]+$/.test(name) || [...pages.values()].some(page => page !== current && page.name === name))
      throw failure("NAME_CONFLICT", "Page name is empty, reserved or already in use");
  }
  function pageFor(key) {
    const live = [...pages.values()].filter(active);
    const page = key ? live.find(p => p.id === key || p.name === key) : live.length === 1 && live[0];
    if (!page)
      throw failure(
          key             ? "PAGE_UNAVAILABLE" :
              live.length ? "PAGE_REQUIRED" :
                            "PAGE_NOT_CONNECTED",
          "Choose a connected page", {candidates: live.map(p => p.id)});
    return page;
  }
  function nextJob(page, lane) {
    for (const job of jobs.values()) {
      if (job.page === page && !job.finished && (!lane || Boolean(job.interrupt) === (lane === "cancel"))) return job;
    }
  }
  function notifyPage(page) {
    for (const wake of page?.waiters?.values() || []) wake();
  }
  function waitForWork(page, lane, ms) {
    page.waiters ??= new Map();
    if (!ms || page.waiters.has(lane) || waiting >= 16) return;
    return new Promise(resolve => {
      waiting++;
      const timer = setTimeout(wake,ms);
      function wake() { clearTimeout(timer); page.waiters.delete(lane); waiting--; resolve(); }
      page.waiters.set(lane,wake);
    });
  }
  function disconnect(p) {
    if (p.online) emitPage(p, "disconnected");
    notifyPage(p);
    p.online = false;
    closeRestore(p);
    onLeave?.(p);
    p.handles?.clear();
    p.paths?.clear();
    for (const job of jobs.values()) {
      if (job.page !== p || job.finished || job.phase === "writing")
        continue;
      finish(
          job, job.phase === "executing" ? "unknown" : "cancelled", null,
          {code: "PAGE_UNAVAILABLE", message: "Page disconnected"});
    }
  }
  function closeSources(j) {
    for (const source of j.sources?.values() || []) {
      try { void Promise.resolve(source.close()).catch(() => {}); }
      catch { /* Cleanup cannot replace an operation failure. */ }
    }
    j.sources?.clear();
  }
  function emitPage(p, action) {
    const {documentVersion = 0, mode, moduleName, activeSide} = p.context;
    events.control("page", action, p.id, {documentVersion, mode, moduleName, activeSide});
  }
  function emitJob(j, action) {
    if (j.internal) return;
    events.control("job", action, j.page?.id ?? null, {
      requestId:j.id, documentVersion:j.documentVersion, side:j.side || null, status:j.phase,
      ...(j.error && {error:{code:j.error.code}}), ...(j.supersededBy && {supersededBy:j.supersededBy})
    });
  }
  function finish(j, status, result, error, context = j.scope) {
    if (pendingIntent === j) pendingIntent = null;
    const interrupt = j.interruptId && jobs.get(j.interruptId);
    if (interrupt?.internal && ["queued","delivered"].includes(interrupt.phase))
      finish(interrupt, "cancelled", null, {code:"CANCELLED", message:"Navigation already finished"});
    closeSources(j);
    j.phase = status;
    notifyPage(j.page);
    j.finished = true;
    j.result = result;
    j.error = error;
    j.payload = null;
    j.documentVersion = context?.documentVersion ?? j.documentVersion;
    j.at = Date.now();
    emitJob(j, status === "cancelled" ? "cancelled" : error ? "failed" : "completed");
  }
  function expireIntent() {
    if (!pendingIntent || Date.now() - pendingIntent.at < catalogue.navigation.intentTtlMs) return;
    const error = failure("STALE_DOCUMENT", "Deferred navigation expired");
    try { log.write("warning", "workbench.intent_expired", error.message, {
      error, operation:"workbench.intent", code:error.code, requestId:pendingIntent.id
    }); } catch { /* Expiration must not depend on diagnostic delivery. */ }
    finish(pendingIntent, "failed", null, errorInfo(error));
  }
  function supersede(job, replacement) {
    job.supersededBy = replacement.id;
    if (job.phase !== "executing") {
      finish(job, "cancelled", null, {code:"CANCELLED", message:"Navigation superseded"});
      return;
    }
    // Executing work owns its terminal receipt. Send exactly one normal interrupt,
    // even if more replacements arrive before that work acknowledges cancellation.
    const id = randomUUID();
    job.interruptId = id;
    jobs.set(id, {id, page:job.page, phase:"queued", internal:true, interrupt:true, documentVersion:0,
      payload:payload(id, "activity cancel", [job.id], {supersededBy:replacement.id}, [])});
    notifyPage(job.page);
  }
  function updateContext(p, value, requireVersion = false) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw failure("INVALID_ARGUMENT", "Expected a document context");
    if ((requireVersion || Object.hasOwn(value,"documentVersion")) &&
        (!Number.isSafeInteger(value.documentVersion) || value.documentVersion < 0))
      throw failure("INVALID_ARGUMENT", "Expected a document version");
    const previous = p.context;
    p.context = pageContext(value, previous);
    if (["documentVersion","mode","moduleName","activeSide"].some(field => previous[field] !== p.context[field]))
      emitPage(p, "context");
  }
  function pageContext(context, previous) {
    if (previous?.documentVersion > (context.documentVersion ?? 0)) return previous;
    const {source,mode,documentVersion,moduleName,occurrence,pair,graphId,activeSide,documentId} = context;
    return {source,mode,documentVersion,moduleName,occurrence,pair,graphId,activeSide,documentId,
      pickerState:["open","selected","busy"].includes(context.pickerState) ? context.pickerState : "closed"};
  }
  function checkDocument(job, context) {
    if (!context?.documentVersion || !job.documentVersion || context.documentVersion === job.documentVersion)
      return true;
    const name = job.payload.name;
    if (job.payload.currentContext)
      return true;
    const error = failure("STALE_DOCUMENT", "Target document changed before execution");
    try { log.error("workbench.stale_document", error, failureScope(job,name,error)); }
    catch { /* A logging failure must not leave the stale job deliverable. */ }
    finish(job, "failed", null, errorInfo(error), job.scope);
    return false;
  }
  function receipt(j) {
    return {
      version: 1,
      protocolVersion: 1,
      requestId: j.id,
      page: j.page?.id ?? null,
      pageId: j.page?.id ?? null,
      side: j.side || null,
      documentVersion: j.documentVersion,
      status: j.phase,
      ...(j.error ? {error: j.error} : {result: j.result ?? null})
    };
  }
  function prune() {
    for (const [id, j] of jobs)
      if (j.finished && Date.now() - j.at > 600000) {
        jobs.delete(id);
        expired.add(id);
      }
    while (expired.size > 4096) expired.delete(expired.values().next().value);
  }
  function lookup(id) {
    prune();
    if (expired.has(id))
      throw failure("REQUEST_EXPIRED", "The receipt retention period has ended");
    const job = jobs.get(id);
    if (!job)
      throw failure("UNKNOWN_REQUEST", "Unknown request");
    return job;
  }
  function fileHandle(p, path) {
    const previous = p.paths.get(path);
    if (previous)
      return previous;
    if (p.handles.size >= 4096) {
      const first = p.handles.keys().next().value;
      p.paths.delete(p.handles.get(first));
      p.handles.delete(first);
    }
    const id = "ngb-file:" + randomUUID();
    p.handles.set(id, path);
    p.paths.set(path, id);
    return id;
  }
  function sourcePath(arg, page, cwd) {
    if (!arg.startsWith("ngb-file:"))
      return resolve(cwd, arg);
    const path = page?.handles.get(arg);
    if (!path)
      throw failure("ACCESS_DENIED", "File selection belongs to another page or expired");
    return path;
  }
  function failureScope(job, operation, error) {
    const scope = {requestId:job.id, page:job.page.id, operation, code:error.code || "COMMAND_FAILED"};
    if (job.side) scope.side = job.side;
    for (const field of ["documentId","graphId","documentVersion"]) {
      if (job.scope?.[field] != null) scope[field] = job.scope[field];
    }
    return scope;
  }
  function recordInputFailure(event, job, operation, error, fileName) {
    try {
      const scope = failureScope(job, operation, error);
      if (fileName) scope.fileName = fileName;
      log.error(event, error, scope);
    } catch { /* Logging must not prevent cleanup or replace the input failure. */ }
  }
  async function prepareInputs({name, args, opts}, page, cwd, job) {
    const design = ["design open", "design add", "compare design"].includes(name);
    const explicit = job.page.attachmentIr && ({
      "timing open":"timing", "timing add":"timing", "golden load":"golden", "cell-config import":"cell-config"
    })[name];
    if (libertyIr && (!job.page.libertyIr || !(name === "liberty load" || name === "files import" ||
        design && job.page.netlistIr || explicit)))
      throw failure("UNAVAILABLE", "Unsupported file command or incompatible page");
    const inputs = [];
    const candidates = [];
    let bytes = 0;
    for (const [index, arg] of args.entries()) {
      if (job.finished)
        break;
      if (libertyIr && arg.includes("\0"))
        throw failure("INVALID_ARGUMENT", "Invalid input name");
      let fileName = basename(arg);
      try {
        const path = opts.text === undefined ? sourcePath(arg, page, cwd) : arg;
        fileName = basename(path);
        let file;
        const netlist = libertyIr && job.page.netlistIr && (design || name === "files import") &&
          (/\.(?:sv|v)$/i.test(fileName) || design && opts.text !== undefined && !opts.name);
        const attachment = explicit || (name === "files import" && job.page.attachmentIr &&
          (/\.json$/i.test(fileName) ? "attachment-json" : /\.(?:rpt|log|timing|sta)$/i.test(fileName) && "timing"));
        if (libertyIr && !netlist && !attachment && (design || name === "files import" && !/\.lib(?:\.gz)?$/i.test(fileName)))
          throw failure("UNAVAILABLE", "Unsupported file type or incompatible page");
        if (libertyIr || opts.text === undefined && (name === "liberty load" || name === "files import" && /\.lib(?:\.gz)?$/i.test(fileName))) {
          const source = opts.text === undefined
            ? await files.openSource(path,Boolean(page),netlist || attachment ? netlistLimits(catalogue.inputTransfer) : catalogue.inputTransfer)
            : inlineLibrary(fileName, opts.text);
          if (job.finished || !job.page.online || job.connection !== job.page.connection) {
            await source.close().catch(() => {});
            throw failure("CANCELLED", "Input job is no longer active");
          }
          const inputId = randomUUID();
          job.sources ??= new Map();
          if (libertyIr) {
            const compressed = !netlist && !attachment && opts.text === undefined && /\.gz$/i.test(source.name);
            const kind = netlist ? "netlist" : attachment || "liberty";
            job.sources.set(inputId,attachLibrary(source,inputId,compressed,kind));
            file = {name:source.name,source:{id:inputId,size:source.size,compressed,kind,version:1}};
            if (netlist || attachment) bytes += source.size;
            if (netlist) {
              const ref = file.source.serverRef = randomUUID();
              if (source.fileIdentity) candidates.push([ref, {name:source.name, path, connection:job.connection,
                ...source.fileIdentity()}]);
            }
          } else {
            job.sources.set(inputId,source);
            file = {name:source.name,source:{id:inputId,size:source.size,chunkBytes:catalogue.inputTransfer.chunkBytes}};
          }
        } else file = opts.text === undefined ? await files.read(path, Boolean(page)) : {name: arg, text: opts.text};
        bytes += file.text === undefined ? 0 : Buffer.byteLength(file.text);
        if (bytes > 24 * 1024 * 1024)
          throw failure("FILE_LIMIT", "Input batch too large");
        inputs.push(file);
      } catch (error) {
        if (job.finished) break;
        const recoverable = name === "files import" && !["ACCESS_DENIED","FILE_LIMIT","UNAVAILABLE"].includes(error.code);
        const reported = libertyIr && (error.path || recoverable) ? libraryInputError(error,fileName) : error;
        if (recoverable) {
          recordInputFailure("workbench.read_failed", job, name, error.path ? reported : error, fileName);
          inputs.push({name: fileName, error: errorInfo(reported)});
          continue;
        }
        if (name === "aig add" || name === "design add" && job.page.context.mode === "AIG") {
          error.files = args.map((a, i) => ({
                                   name: i === index ? fileName : basename(page?.handles.get(a) || a),
                                   status: i === index ? "failed" : "uncommitted"
                                 }));
        }
        throw reported;
      }
    }
    if (candidates.length && !job.finished && job.connection === job.page.connection)
      rememberSources(job.page, candidates);
    return inputs;
  }
  function inlineLibrary(name, text) {
    let bytes = Buffer.from(text);
    return {name, size:bytes.length, async close() { bytes = null; }, async readBytes(offset) {
      const end = Math.min(offset + catalogue.inputTransfer.chunkBytes, bytes.length);
      return Uint8Array.from(bytes.subarray(offset, end));
    }};
  }
  function commandSide(row, args, opts) {
    return row.sideArgument === undefined ? opts.side : args[row.sideArgument];
  }
  function payload(id, name, args, opts, inputs) {
    const options = {...opts};
    delete options.text;
    const row = definitions.get(name);
    if (libertyIr && inputs.length) {
      args = args.slice(0, row.inputStart);
      delete options.name;
    }
    return {id, name, args, side:commandSide(row,args,opts), opts:options, files:inputs, output:!!row.output, modes:row.modes,
      ...(row.currentContext || navigation(row,opts) ? {currentContext:true} : {})};
  }
  function changePage(name, args, opts) {
    if (name === "page rename") {
      const page = pageFor(args[0]);
      validatePageName(args[1], page);
      page.name = args[1];
      notifyPage(page);
      return done(describe(page), page.id);
    }
    if (pages.size >= 2048)
      throw failure("PAGE_LIMIT", "Page limit reached");
    if (opts.name !== undefined) validatePageName(opts.name);
    const page = {id:"p"+ ++serial,name:opts.name || "",resume:randomUUID(),context:{},online:false};
    pages.set(page.id, page);
    return done({id: page.id, href: "/#ngb=" + pair + "&page=" + page.id + "&resume=" + page.resume}, page.id);
  }
  function pageMutation(name, args, opts) {
    const id = opts["request-id"];
    if (!id) return changePage(name, args, opts);
    // Match the original selector even if a successful rename has since changed it.
    const key = createHash("sha256").update(JSON.stringify([name, args, opts.name ?? null])).digest("hex");
    prune();
    if (expired.has(id) || jobs.has(id)) {
      const previous = lookup(id);
      if (previous.key !== key)
        throw failure("REQUEST_CONFLICT", "Request ID already used with different arguments");
      return receipt(previous);
    }
    if (jobs.size >= 2048) throw failure("QUEUE_FULL", "Workbench queue is full");
    const job = {id, key, phase:"committed", documentVersion:0, finished:true, at:Date.now()};
    try {
      const changed = changePage(name, args, opts);
      job.page = pages.get(changed.page);
      job.documentVersion = job.page.context.documentVersion ?? 0;
      job.result = changed.result;
    } catch (error) {
      job.phase = "failed";
      job.error = errorInfo(error);
      log.error("workbench.page_failed", error, {operation:name, code:job.error.code, requestId:id});
    }
    jobs.set(id, job);
    return receipt(job);
  }
  async function command(b, browserPage, shell = false) {
    const {name, args, opts} = parseCommand(b.argv);
    const row = definitions.get(name);
    if (shell && !row.shell) throw failure("ACCESS_DENIED", "Command unavailable over HTTP");
    const cwd = browserPage ? files.defaultPath : resolve(b.cwd || ".");
    if (name === "commands" && opts.available) {
      const key = opts.page || b.page;
      let page;
      try {
        if (key || opts.side || [...pages.values()].some(active)) page = pageFor(key);
        if (opts.side && page?.context.mode !== "Compare")
          throw failure("INVALID_SIDE", "Only a Compare page has sides A and B");
      } catch (error) {
        log.error("workbench.catalogue_failed", error, {operation:name, code:error.code,
          requestId:opts["request-id"] || b.id, page:page?.id || key, side:opts.side});
        error.diagnosticRecorded = true;
        throw error;
      }
      const mode = page?.context.mode;
      return done(catalogue.commands.filter(row => {
        if (row.capability !== "v1") return false;
        if (row.target !== "page") return !opts.side;
        if (!page || row.modes && !row.modes.includes(mode)) return false;
        if (opts.side ? !row.compareSide : mode === "Compare" && row.compareSide === "required") return false;
        return !row.pickerStates || row.pickerStates.includes(page.context.pickerState || "closed");
      }), page?.id);
    }
    if (name === "commands" || name === "help")
      return done(catalogue.commands.filter(d => !args.length || d.name.startsWith(args.join(" "))));
    if (["start", "stop", "status", "cmd", "quit"].includes(name))
      throw failure("INVALID_ARGUMENT", "Use this command at the launcher or prompt");
    if (name === "page list")
      return done([...pages.values()].filter(active).map(describe));
    if (name === "page new" || name === "page rename")
      return pageMutation(name, args, opts);
    if (name.startsWith("page ")) {
      if (name === "page wait") {
        const known = pages.get(args[0]) || [...pages.values()].find(page => page.name === args[0]);
        if (known && !active(known))
          return {version:1,protocolVersion:1,status:"waiting",page:known.id,pageId:known.id};
      }
      const p = pageFor(args[0]);
      return done(describe(p), p.id);
    }
    if (name.startsWith("job ")) {
      const j = lookup(args[0]);
      if (shell && !j.shell) throw failure("ACCESS_DENIED", "Receipt unavailable over HTTP");
      if (name === "job cancel" && !j.finished) {
        if (["executing", "writing"].includes(j.phase))
          throw failure("ALREADY_EXECUTING", "Page has begun applying this command");
        finish(j, "cancelled", null, {code: "CANCELLED", message: "Cancelled before execution"});
      }
      return receipt(j);
    }
    if (name === "fs roots")
      return done(files.roots);
    if (name === "fs pwd")
      return done({path: cwd});
    if (name.startsWith("fs ")) {
      const path = resolve(cwd, args[0] || ".");
      if (name === "fs cd")
        return done({path: (await files.list(path, "", 1, !!browserPage)).path});
      if (name === "fs complete") {
        const endsInDirectory = /[\\/]$/.test(args[0]) || args[0] === "";
        return done(await files.list(
            endsInDirectory ? path : dirname(path), endsInDirectory ? "" : basename(path), 1, !!browserPage,
            true));
      }
      return done(await files.list(path, opts.filter || "", Number(opts["page-number"] || 1), !!browserPage));
    }
    const id = opts["request-id"] || b.id || randomUUID();
    if (typeof id !== "string" || Buffer.byteLength(id) > 1024)
      throw failure("INVALID_ARGUMENT", "Invalid request ID");
    prune();
    if (expired.has(id))
      throw failure("REQUEST_EXPIRED", "The receipt retention period has ended");
    const previous = jobs.get(id);
    const selector = browserPage?.id || opts.page || b.page || "";
    const untargeted = opts.deferred && !selector && !opts.side;
    const buffer = untargeted && ![...pages.values()].some(active);
    // A retry refers to the originally resolved page, even after it goes offline or is renamed.
    if (previous && ((shell && !previous.shell) || (selector !== previous.selector && selector !== previous.page?.id &&
        (!selector || selector !== previous.page?.name))))
      throw failure("REQUEST_CONFLICT", "Request ID already used for another target");
    const p = previous ? previous.page : buffer ? null : browserPage || pageFor(selector);
    const semanticOptions =
        Object.entries(opts)
            .filter(([key]) => !["request-id", "timeout", "async", "json", "page"].includes(key))
            .sort(([a], [b]) => a.localeCompare(b));
    const fingerprint =
        createHash("sha256").update(JSON.stringify([untargeted ? null : p?.id, cwd, name, args, semanticOptions])).digest("hex");
    if (previous) {
      if (previous.key !== fingerprint)
        throw failure("REQUEST_CONFLICT", "Request ID already used with different arguments");
      return receipt(previous);
    }
    const replaced = buffer ? (pendingIntent ? [pendingIntent] : []) : !opts.supersede ? [] :
      [...jobs.values()].filter(job => job.page === p && job.navigation && !job.finished &&
        !job.supersededBy && job.side === opts.side);
    const reserved = replaced.some(job => job.phase === "executing") ? 1 : 0;
    if (jobs.size + reserved >= 2048 ||
        [...jobs.values()].filter(j => !j.finished).length - replaced.length + 2 * reserved >= 64)
      throw failure("QUEUE_FULL", "Workbench queue is full");
    const j = {
      id,
      key: fingerprint,
      page: p,
      connection: p?.connection,
      selector,
      scope:p?.context,
      navigation:navigation(row, opts),
      shell:row.shell,
      side: commandSide(definitions.get(name),args,opts),
      interrupt:definitions.get(name).interrupt,
      phase: "reading",
      at: Date.now(),
      documentVersion: p?.context.documentVersion || 0
    };
    jobs.set(id, j);
    for (const old of replaced) supersede(old, j);
    if (buffer) pendingIntent = j;
    emitJob(j, "accepted");
    async function prepare() {
      try {
        const inputs =
            inputCommands.has(name) ? await prepareInputs({name, args:args.slice(definitions.get(name).inputStart), opts}, browserPage, cwd, j) : [];
        if (j.finished)
          return;
        if (definitions.get(name).output && (opts.out || !opts.download && args[0] !== "download")) {
          if (browserPage)
            throw failure("ACCESS_DENIED", "Use the terminal to write server output");
          j.output = resolve(cwd, args[0]);
          j.overwrite = !!opts.overwrite;
        }
        j.payload = payload(id, name, args, opts, inputs);
        j.phase = "queued";
        notifyPage(p);
      } catch (error) {
        if (j.finished)
          return;
        recordInputFailure("workbench.prepare_failed", j, name, error);
        finish(j, "failed", null, errorInfo(error));
      }
    }
    if (opts.async)
      void prepare();
    else
      await prepare();
    return receipt(j);
  }
  async function handle(b, admin, shell = false) {
    if (b?.version !== 1)
      throw failure("PROTOCOL_VERSION", "Expected protocol version 1");
    if (stopping && (admin || shell || !["poll", "leave"].includes(b.op)))
      throw failure("SERVER_STOPPING", "Workbench is stopping");
    expireIntent();
    if (admin || shell) {
      if (b.op === "command") {
        const response = await command(b, null, shell);
        return {requestId: b.id || randomUUID(), side: null, documentVersion: 0, ...response};
      }
      if (b.op === "status") {
        const job = lookup(b.id);
        if (shell && !job.shell) throw failure("ACCESS_DENIED", "Receipt unavailable over HTTP");
        return receipt(job);
      }
      throw failure("INVALID_ARGUMENT", "Unknown control operation");
    }
    if (["startup-open","startup-ir","startup-close"].includes(b.op)) {
      if (!startupIr) throw failure("UNAVAILABLE", "Startup data is unavailable");
      return startupIr.read(b);
    }
    if (b.op === "join") {
      if (b.token !== pair)
        throw failure("ACCESS_DENIED", "Pair this browser");
      let p = pages.get(b.page);
      if (!p || p.resume !== b.resume || (active(p) && !b.reload)) {
        if (pages.size >= 2048)
          throw failure("PAGE_LIMIT", "Page limit reached");
        p = {id: "p" + ++serial, resume: randomUUID(), name: "", context: {}};
        pages.set(p.id, p);
      } else
        disconnect(p);
      Object.assign(
          p,
          {online: true, context:{}, connection: randomUUID(), seen: Date.now(), handles: new Map(), paths: new Map(), eventVersions:new Map(),
           libertyIr: libertyIr && b.libertyIr === 1,
           netlistIr: libertyIr && b.libertyIr === 1 && b.netlistIr === 1,
           attachmentIr: libertyIr && b.libertyIr === 1 && b.attachmentIr === 1});
      if (pendingIntent) {
        Object.assign(pendingIntent, {page:p, connection:p.connection, scope:p.context});
        pendingIntent = null;
      }
      emitPage(p, "connected");
      return {page:p.id, connection:p.connection, resume:p.resume, cancelLane:true, eventsSubscribed:events.subscribed(),
        ...(b.libertyIr === 1 && {fileInput:libertyIr ? "ir-v1" : "legacy"})};
    }
    const p = pages.get(b.page);
    if (stopping && b.op === "poll" && p && p.connection === b.connection) return {stopping:true};
    if (p?.online && !active(p)) disconnect(p);
    if (!p || !p.online || p.connection !== b.connection)
      throw failure("PAGE_UNAVAILABLE", "Page connection expired");
    p.seen = Date.now();
    if (["restore-open", "restore-ir", "restore-close"].includes(b.op)) return restore(p, b);
    if (b.op === "leave") {
      disconnect(p);
      return {};
    }
    if (b.op === "pulse")
      return {};
    if (b.op === "context-update") {
      updateContext(p, b.context, true);
      return {};
    }
    if (b.op === "events-status") return {eventsSubscribed:events.subscribed()};
    if (b.op === "events-publish") return events.publish(b.event, p.id);
    if (b.op === "list") {
      const list = await files.list(b.path, b.filter || "", Number(b.number ?? 1));
      if (!p.online || p.connection !== b.connection)
        throw failure("PAGE_UNAVAILABLE","Page connection expired");
      for (const e of list.entries)
        if (!e.directory)
          e.handle = fileHandle(p, resolve(list.path, e.name));
      return list;
    }
    if (b.op === "import") {
      if (!inputCommands.has(b.argv?.slice(0, 2).join(" ")))
        throw failure("ACCESS_DENIED", "Invalid picker action");
      const {opts} = parseCommand(b.argv);
      if (libertyIr && opts.text !== undefined)
        throw failure("ACCESS_DENIED", "Picker inputs must be server files");
      if (opts.page && opts.page !== p.id)
        throw failure("ACCESS_DENIED", "Invalid file picker target");
      return command(b, p);
    }
    if (b.op === "poll") {
      if (b.context !== undefined) updateContext(p, b.context);
      const lane = b.lane || "";
      if (!["","work","cancel"].includes(lane)) throw failure("INVALID_ARGUMENT","Invalid poll lane");
      const eventsChanged = (p.eventVersions.get(lane) || 0) !== eventsVersion;
      let j = nextJob(p,lane);
      if ((!j || j.phase === "reading") && !eventsChanged) {
        const waitMs = Math.min(8000,Math.max(0,Number(b.waitMs) || 0));
        if (waitMs) {
          await waitForWork(p,lane,waitMs);
          if (stopping) return {stopping:true};
          if (!p.online || p.connection !== b.connection) throw failure("PAGE_UNAVAILABLE","Page connection expired");
          j = nextJob(p,lane);
        }
      }
      p.eventVersions.set(lane,eventsVersion);
      if (!j || !["queued","delivered"].includes(j.phase) || !checkDocument(j,p.context))
        return {name:p.name, eventsSubscribed:events.subscribed()};
      j.phase = "delivered";
      return {job:{...j.payload,files:[],hasInputs:j.payload.files.length > 0},name:p.name,eventsSubscribed:events.subscribed()};
    }
    const j = lookup(b.id);
    if (j.page !== p)
      throw failure("ACCESS_DENIED", "Job belongs to another page");
    if (b.op === "status")
      return receipt(j);
    if (b.op === "inputs") {
      if (!["delivered","executing"].includes(j.phase)) throw failure("INVALID_STATE","Input delivery no longer active");
      return {files:j.payload.files};
    }
    if (b.op === "input-chunk" || b.op === "input-ir") {
      if ((b.op === "input-ir") !== libertyIr)
        throw failure("UNAVAILABLE", "Input protocol not enabled");
      if (j.phase !== "executing" || j.connection !== p.connection)
        throw failure("INVALID_STATE", "Input delivery no longer active");
      const source = typeof b.inputId === "string" && j.sources?.get(b.inputId);
      if (!source) throw failure("ACCESS_DENIED", "Input belongs to another request or expired");
      if (!libertyIr && (!Number.isSafeInteger(b.offset) || b.offset < 0 || b.offset > source.size))
        throw failure("INVALID_ARGUMENT", "Invalid input byte offset");
      try {
        const result = libertyIr ? await source.readFrame(b.index) : await source.readChunk(b.offset);
        if (j.finished || !p.online || p.connection !== b.connection || j.sources?.get(b.inputId) !== source)
          throw failure("CANCELLED", "Input job is no longer active");
        return result;
      } catch (error) {
        if (j.finished || !p.online || p.connection !== b.connection || j.sources?.get(b.inputId) !== source)
          throw failure("CANCELLED", "Input job is no longer active");
        if (error.code === "INVALID_STATE" || error.code === "INVALID_ARGUMENT") throw error;
        const reported = libertyIr ? libraryInputError(error,source.name) : error;
        recordInputFailure("workbench.input_failed", j, b.op, error.path ? reported : error, source.name);
        // The browser owns the batch result: other inputs may still commit.
        // Revoke only this source so retries cannot reread or relog its failure.
        j.sources.delete(b.inputId);
        try { void Promise.resolve(source.close()).catch(() => {}); }
        catch { /* Cleanup cannot replace the original input error. */ }
        throw reported;
      }
    }
    if (b.op === "picker-files") {
      if (j.phase !== "executing" || j.payload.name !== "files submit")
        throw failure("INVALID_STATE", "No active picker submission");
      if (j.preparingInputs) throw failure("ACCESS_DENIED", "Picker input preparation is already active");
      const c = parseCommand(b.argv);
      if (!inputCommands.has(c.name) || c.opts.text !== undefined || c.opts.page && c.opts.page !== p.id)
        throw failure("ACCESS_DENIED", "Invalid file picker action");
      closeSources(j);
      j.preparingInputs = true;
      let inputs;
      try {
        const args = c.args.slice(definitions.get(c.name).inputStart);
        inputs = await prepareInputs({...c, args}, p, files.defaultPath, j);
      }
      catch (error) { closeSources(j); throw error; }
      finally { j.preparingInputs = false; }
      if (j.finished || !p.online || p.connection !== b.connection)
        throw failure("CANCELLED", "Picker job is no longer active");
      return payload(j.id, c.name, c.args, c.opts, inputs);
    }
    if (b.op === "grant") {
      if (j.phase !== "delivered") return {granted:j.phase === "executing"};
      if (b.context !== undefined) updateContext(p, b.context);
      if (!checkDocument(j, p.context)) return {granted:false};
      if (j.payload.currentContext) {
        j.scope = p.context;
        j.documentVersion = p.context.documentVersion ?? 0;
      }
      j.phase = "executing";
      return {granted: true};
    }
    if (b.op === "ack" && j.finished)
      return receipt(j);
    if (b.op === "ack" && j.phase === "writing")
      return j.write;
    if (b.op === "ack" && j.phase === "executing") {
      if (Object.hasOwn(b,"error") && (typeof b.error?.code !== "string" || !b.error.code))
        throw failure("INVALID_ARGUMENT", "Expected a command error code");
      if (b.context !== undefined) updateContext(p, b.context);
      const context = p.context;
      if (!b.error && j.output) {
        j.phase = "writing";
        j.write = (async () => {
          try {
            const result = await files.output(j.output, b.result.text, j.overwrite);
            finish(j, "committed", result, null, context);
          } catch (error) {
            log.error("workbench.export_failed", error, failureScope(j,j.payload.name,error));
            finish(j, "failed", null, errorInfo(error), context);
          }
          return receipt(j);
        })();
        try { return await j.write; }
        finally { delete j.write; }
      }
      finish(j, b.error ? (b.error.code === "CANCELLED" ? "cancelled" : "failed") : b.result?.partial ? "partial" : "committed", b.result, b.error, context);
      return receipt(j);
    }
    throw failure("INVALID_STATE", "Unexpected page operation");
  }
  const sweep = setInterval(() => {
    expireIntent();
    for (const p of pages.values())
      if (p.online && !active(p))
        disconnect(p);
  }, 5000);
  sweep.unref();
  // Acknowledge intentional shutdown on both poll lanes. A suspended page
  // must never keep the launcher alive indefinitely.
  function stopPolling() {
    stopping = true;
    const pending = new Set([...pages.values()].filter(active));
    if (!pending.size) return;
    return new Promise(resolve => {
      function finish() {
        onLeave = null;
        clearTimeout(deadline);
        setImmediate(resolve); // Let the final leave response flush.
      }
      const deadline = setTimeout(finish, 400);
      onLeave = page => { if (pending.delete(page) && !pending.size) finish(); };
      for (const page of pending) notifyPage(page);
    });
  }
  return {pair,handle,events,stopPolling,close() {
    stopping = true;
    events.close();
    clearInterval(sweep);
    for (const page of pages.values()) if (page.online) disconnect(page);
  }};
}
