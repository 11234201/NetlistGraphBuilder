# Linux 原生单文件启动器（`native/`）

先按 [Linux 构建指南](../docs/LINUX_SINGLE_FILE_LAUNCHER.md#2-从源码构建与测试) 准备 QuickJS-ng 与 zlib 的固定版本，设置 `NGB_QUICKJS_DIR`、`NGB_ZLIB_DIR`，再在仓库根目录构建并测试。

```sh
cmake -S . -B build/linux -DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_TESTS=ON
cmake --build build/linux -j2
ctest --test-dir build/linux --output-on-failure
```

- **构建产物路径**：从仓库根目录构建时，生成的可执行文件位于 `build/linux/native/ngb`；若直接以 `cmake -S native -B build/ngb` 方式独立构建，则生成于 `build/ngb/ngb`。
- 编译需要 CMake 3.16+、C11 和 C++17 编译器、POSIX threads、gzip、Node.js 和 Git。运行集成测试需要 Python 3.6+，运行 Tcl 辅助脚本测试还需 `tclsh`。
- 单文件 ELF 包含离线文件解析器、前端资源、185 条工作台命令目录、ELK 及 Graphviz/Viz.js。运行时无需外部 `src/`、Node.js 或 Python。可用 `--licenses` 核对包括 QuickJS-ng 和 zlib 在内的第三方许可。

完整构建选项、CMake 安装集成、CLI 启动协议与 Tcl 接口契约请参阅 [Linux 单文件启动器指南](../docs/LINUX_SINGLE_FILE_LAUNCHER.md) 及 [Linux 启动器维护记录](../docs/plans/linux_launcher_maintenance.md)。
