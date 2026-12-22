// Build-only inputs. The resulting program has no module search path.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildModuleGraph, readModuleSources } from "./module_graph.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const env = process.env;
const out = resolve(process.argv[2] || join(root, "dc_runs/file_ir_runtime"));
const target = env.NGB_IR_TARGET;
const targets = ["x86_64-linux-gnu.2.17", "x86_64-windows-gnu"];
if (target && (!targets.includes(target) || !env.NGB_ZIG)) throw new Error("Use NGB_ZIG and a supported NGB_IR_TARGET");
const exe = join(out, target === targets[1] ? "ngb-file-ir.exe" : "ngb-file-ir");
mkdirSync(out, { recursive: true });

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
const qjs = dependency("NGB_QUICKJS_DIR", "db870fd4619bf8c659cf85dd092101ea2a1a8a07", "QUICKJS-NG-LICENSE.txt");
const zlib = dependency("NGB_ZLIB_DIR", "da607da739fa6047df13e66a2af6b8bec7c2a498", "ZLIB-LICENSE.txt");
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
console.log(JSON.stringify({ modules: include.size, target: target || "native", bytes: statSync(exe).size }));
