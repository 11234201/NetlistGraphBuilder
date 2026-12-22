# Linux 离线源码包与文件解析器

## 使用发布包

Linux x86-64 源码包面向 glibc 2.17 及以上系统。服务器需要 Bash、常用系统命令和 Node.js 18+ 或带完整标准库的 Python 3.6+。只有 Python 时，`./ngb` 会调用包里的 `runtime/ngb-file-ir`。启动和导入不需要下载依赖、运行 npm 或安装系统 Node。

在可信发布渠道取得同一版本的 `.tar.gz` 和 `.sha256`，并核对发布方公布的摘要。以下命令中的版本号替换为实际版本。解压到新目录，保留可执行位。

```bash
name=NetlistGraphBuilder-v1.10.6-linux-x86_64-source
sha256sum -c "$name.tar.gz.sha256"
tar -xzf "$name.tar.gz"
cd "$name"
unset NGB_FILE_IR_RUNTIME
runtime/ngb-file-ir --version
NGB_RUNTIME=python ./ngb start --no-open --port 0
```

解析器应返回 `ngb-file-ir/2`。也可用 `bash ngb`，或直接运行 `python3 -u tools/serve.py`。日常使用可以省略 `NGB_RUNTIME=python`，入口默认优先选择兼容的 Node。Windows 离线包始终使用自己的 `runtime/ngb-file-ir.exe`。

在 SSH 服务器启动时，把服务端口转发到客户端，用当前启动链接打开浏览器。保留链接的查询参数和片段，不把配对链接写入报告。工作台从服务器读取文件，在服务器解析，向当前页发送 IR。浏览器文件选择器打开的本地文件在本页解析。已保存的服务器引用仅供原页面重连后申请读取，文件不可访问、已变更或服务已重启时需要重新选择。

Python 启动时如果缺少程序、没有执行权限或版本不匹配，服务会在发布 ready 前退出。检查安装目录权限与 `--version`，从同一发布包重新解压到新目录。保持 `status` 和 `stop` 可用，先停止旧服务，再启动新服务并重新配对。回退时切换整个包，避免混用旧页面或单独替换内核。等待命令超时后，先按原请求号查询 `job status`，确认状态再决定是否重试。

## 从干净的 Git 提交制作包

普通 Git 归档没有预编译解析器。以下步骤由构建机执行。准备 Git、Node.js 18+、Python 3、GNU readelf、Zig 0.13.0 及与构建脚本所列提交一致的干净 QuickJS-ng、zlib 源码目录。把 `NGB_ZIG` 指向 Zig 可执行文件，把 `NGB_QUICKJS_DIR` 和 `NGB_ZLIB_DIR` 分别指向两个源码目录。构建输出放在 `dc_runs/`，不要提交二进制或缓存。

```bash
set -eu
export NGB_IR_TARGET=x86_64-linux-gnu.2.17
runtime=dc_runs/file_ir_linux
node tools/build_file_ir_runtime.mjs "$runtime"
node tools/build_file_ir_runtime.mjs "$runtime" --check-build "$NGB_IR_TARGET"
python3 -B tests/e2e/launcher_source_archive.py
python3 -B tests/e2e/file_ir_source_package.py "$runtime"
python3 -B tools/package_file_ir_source.py --runtime-dir "$runtime" --development
```

开发包文件名含 `-dev-<短提交号>`，包内写入 `SOURCE-COMMIT`。测试会在隔离路径运行源码入口、启动文件、压缩库导入、错误包与恢复。开发检出也可用 `export NGB_FILE_IR_RUNTIME="$PWD/$runtime/ngb-file-ir"` 指向这次构建的绝对路径。

正式包需要同一提交通过[标准发布验收](../release_acceptance.md)，把可信报告路径设置到 `NGB_RELEASE_REPORT`。运行以下命令会再次核验报告，拒绝脏工作树、源码或内核不匹配、缺少许可和已有的同名输出。

```bash
python3 -B tools/package_file_ir_source.py --runtime-dir "$runtime" \
  --acceptance-report "$NGB_RELEASE_REPORT"
name="NetlistGraphBuilder-v$(node -p 'require("./package.json").version')-linux-x86_64-source"
python3 -B tools/package_file_ir_source.py --verify "dist/$name.tar.gz" \
  --acceptance-report "$NGB_RELEASE_REPORT"
```

核验工具在构建机上从 Git 重新读取同一快照，逐文件核对内容和权限，按模块依赖重新计算解析器输入、二进制和许可证摘要，检查 ELF 类型、动态依赖及 GLIBC 符号版本。校验已有压缩包时不会执行其中的程序。正式包内包含 `RELEASE-COMMIT`、`ELKJS-LICENSE.md`、QuickJS-ng 与 zlib 许可、Graphviz 随附许可和 `runtime/ngb-file-ir.build.json`。清单和校验和用于发现文件错配，可信来源仍由发布渠道保证。

## Windows 发布准备

在同一提交上把 `NGB_IR_TARGET` 改为 `x86_64-windows-gnu`，指定另一个输出目录重建。先用 `node tools/build_file_ir_runtime.mjs <目录> --check-build x86_64-windows-gnu` 检查，再把 `ngb-file-ir.exe`、`ngb-file-ir.build.json`、`QUICKJS-NG-LICENSE.txt` 和 `ZLIB-LICENSE.txt` 一起复制到 Windows 构建机。设置 `NGB_FILE_IR_DIRECTORY` 指向该目录。构建机仍需 Windows x64 CPython 3.10+，交付包携带私有 Python。

```powershell
npm run release:windows -- -PackageSuffix local
npm run release:windows -- -AcceptanceReport "$env:NGB_RELEASE_REPORT"
```

Windows 的 ZIP、离线启动、Tcl、双页和异常退出需在实际 Windows 主机上分别复验。签收记录中区分开发包与正式包，按[交付和回退清单](../plans/server_file_ir_acceptance_2026_12.md)核对对应提交和测试环境。
