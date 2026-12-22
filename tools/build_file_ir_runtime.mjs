// Build-only inputs. The resulting program has no module search path.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildModuleGraph, readModuleSources } from "./module_graph.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const env = process.env;
const out = resolve(process.argv[2] || join(root, "dc_runs/file_ir_runtime"));
const checking = process.argv[3] === "--check-build";
const target = checking ? process.argv[4] : env.NGB_IR_TARGET;
const targets = ["x86_64-linux-gnu.2.17", "x86_64-windows-gnu"];
if (checking && (!targets.includes(target) || process.argv.length !== 5))
  throw new Error("Use <directory> --check-build <target>");
if (!checking && target && (!targets.includes(target) || !env.NGB_ZIG))
  throw new Error("Use NGB_ZIG and a supported NGB_IR_TARGET");
const exe = join(out, target === targets[1] ? "ngb-file-ir.exe" : "ngb-file-ir");
const manifest = join(out, "ngb-file-ir.build.json");
const notices = ["QUICKJS-NG-LICENSE.txt", "ZLIB-LICENSE.txt"];
if (!checking) mkdirSync(out, { recursive: true });

const licenses = [];
function dependency(variable, commit, license) {
  if (!env[variable]) throw new Error("Set " + variable + " to the clean upstream source checkout");
  const path = resolve(env[variable]);
  const git = (...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain"))
    throw new Error("Unexpected revision or modified dependency: " + variable);
  if (process.argv[3] === "--verify-only") return path;
  copyFileSync(join(path, "LICENSE"), join(out, license));
  licenses.push(license + "\n" + readFileSync(join(path, "LICENSE"), "utf8"));
  return path;
}
const qjs = !checking && dependency("NGB_QUICKJS_DIR", "db870fd4619bf8c659cf85dd092101ea2a1a8a07", notices[0]);
const zlib = !checking && dependency("NGB_ZLIB_DIR", "da607da739fa6047df13e66a2af6b8bec7c2a498", notices[1]);
if (process.argv[3] === "--verify-only") process.exit(0);

// Embed only the transitive static dependencies of the parser entry.
const entry = "native/file_ir/parse_input.js";
const sources = new Map([...readModuleSources(join(root, "src"))].map(([key, text]) => ["src/" + key, text]));
sources.set(entry, readFileSync(join(root, entry), "utf8"));
const sharedParser = "native/file_ir/parse_text.js";
sources.set(sharedParser, readFileSync(join(root, sharedParser), "utf8"));
const { graph, diagnostics } = buildModuleGraph(sources);
const include = new Set([entry]);
for (const name of include) {
  const error = diagnostics.find(value => value.startsWith(name + ":"));
  if (error) throw new Error(error);
  for (const { target, kind } of graph.get(name)) {
    if ((target !== sharedParser && !/^src\/(?!app\/|ui\/|platform\/)/.test(target)) ||
        !/^(?:Import|Export\w+)Declaration$/.test(kind))
      throw new Error("Unexpected dependency in offline parser: " + name + " -> " + target);
    include.add(target);
  }
}

// Reconstruct the input set from the actual module graph. Never let a
// manifest select the files the verifier reads. Git snapshots use LF.
const hash = data => createHash("sha256").update(data).digest("hex");
const inputs = {};
for (const name of [...include].sort()) {
  const text = sources.get(name).replaceAll("\r\n", "\n");
  sources.set(name, text);
  inputs[name] = hash(text);
}
for (const name of ["native/file_ir/file_ir_runtime.c", "tools/build_file_ir_runtime.mjs", "tools/module_graph.mjs"])
  inputs[name] = hash(readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n"));

function buildRecord() {
  const binary = readFileSync(exe);
  const protocol = "ngb-file-ir/2";
  if (target === targets[0] && (!binary.subarray(0, 6).equals(Buffer.from("\x7fELF\x02\x01")) ||
      binary.readUInt16LE(18) !== 62)) throw new Error("Expected x86-64 Linux ELF parser");
  if (target === targets[1]) {
    const pe = binary.readUInt32LE(60);
    if (binary.readUInt16LE(0) !== 0x5a4d || binary.readUInt32LE(pe) !== 0x4550 || binary.readUInt16LE(pe+4) !== 0x8664)
      throw new Error("Expected x64 Windows PE parser");
  }
  if (!binary.includes(protocol + "\0")) throw new Error("Wrong parser protocol");
  for (const name of include)
    if (!binary.includes(name + "\0") || !binary.includes(sources.get(name) + "\0"))
      throw new Error("Missing or stale embedded parser module: " + name);
  const noticeHashes = {};
  for (const name of notices) {
    const bytes = readFileSync(join(out, name));
    if (!bytes.length || !binary.includes(name + "\n" + bytes.toString("utf8")))
      throw new Error("Missing or stale parser notice: " + name);
    noticeHashes[name] = hash(bytes);
  }
  return {version:1, protocol, target:target || "native", binarySha256:hash(binary), inputs, notices:noticeHashes};
}
if (checking) {
  if (!isDeepStrictEqual(buildRecord(), JSON.parse(readFileSync(manifest, "utf8"))))
    throw new Error("Parser build manifest does not match this source snapshot, target and binary");
  console.log(JSON.stringify({verified:true, target, modules:include.size}));
  process.exit(0);
}

const declarations = [], entries = [];
for (const name of [...include].sort()) {
  const bytes = Buffer.from(sources.get(name));
  const id = "module_" + entries.length;
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 128)
    chunks.push(bytes.subarray(offset, offset + 128).join(","));
  declarations.push("static const unsigned char " + id + "[] = {\n" + chunks.join(",\n") + ",0};");
  entries.push("  {" + JSON.stringify(name) + ", " + id + ", " + bytes.length + "}");
}
writeFileSync(join(out, "parser_modules.h"), declarations.join("\n") +
  "\nstatic const struct module modules[] = {\n" + entries.join(",\n") + "\n};\n" +
  "static const char parser_licenses[] = " + JSON.stringify(licenses.join("\n")) + ";\n");
if (process.argv[3] === "--embed-only") process.exit(0);

const sourceFiles = (dir, names) => names.split(" ").map(name => join(dir, name + ".c"));
const compiler = target ? env.NGB_ZIG : env.CC || "cc";
const args = target ? ["cc", "-target", target] : [];
if (target === targets[1]) args.push("-DWIN32_LEAN_AND_MEAN");
execFileSync(compiler, [...args, "-O2", "-std=gnu11", "-DNDEBUG", "-D_GNU_SOURCE",
  "-I", qjs, "-I", zlib, "-I", out, join(root, "native/file_ir/file_ir_runtime.c"),
  ...sourceFiles(qjs, "quickjs cutils dtoa libregexp libunicode"),
  ...sourceFiles(zlib, "inflate inffast inftrees zutil crc32 adler32"),
  "-lm", "-pthread", "-s", "-o", exe], {
  cwd: out, stdio: "inherit", env: { ...env, ZIG_GLOBAL_CACHE_DIR: join(out, "cache") }
});
writeFileSync(manifest, JSON.stringify(buildRecord(), null, 2) + "\n");
console.log(JSON.stringify({ modules: include.size, target: target || "native", bytes: statSync(exe).size }));
