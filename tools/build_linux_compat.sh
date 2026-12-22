#!/usr/bin/env bash
set -euo pipefail

Usage() {
    cat <<'EOF'
Usage: bash tools/build_linux_compat.sh [--build-dir DIR] [--jobs N]
       [--toolchain FILE | --zig FILE] [--max-glibc VERSION] [--abi-only BINARY]

Run inside the target build environment, such as a manylinux2014 container.
Set NGB_QUICKJS_DIR and NGB_ZLIB_DIR to the pinned source checkouts.
On newer x86-64 Linux hosts, --zig FILE selects Zig's glibc 2.17 toolchain.
The default glibc ceiling is 2.17. --abi-only checks an existing binary.
EOF
}

ReportFailure() {
    printf '{"level":"error","details":{"operation":"release.linux-compat","code":"%s","stage":"%s","error":{"exitCode":%s,"message":"%s"}}}\n' \
        "$1" "$stage" "$2" "$3" >&2
}

InvalidArgument() {
    ReportFailure linux-compat.invalid-argument 2 "$1"
    exit 2
}

stage=arguments
trap 'status=$?; ReportFailure linux-compat.command-failed "$status" "See tool diagnostics above"; exit "$status"' ERR
scriptDir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
projectDir=$(cd -- "$scriptDir/.." && pwd -P)
buildDir="$projectDir/dc_runs/linux_compat/build"
maxGlibc=2.17
jobs=2
toolchain=
zig=
binary=
while [[ $# -gt 0 ]]; do
    case "$1" in
        --help|-h) Usage; exit 0 ;;
        --build-dir|--jobs|--toolchain|--zig|--max-glibc|--abi-only)
            [[ $# -ge 2 && -n $2 && $2 != --* ]] || InvalidArgument 'Missing option value'
            case "$1" in
                --build-dir) buildDir=$2 ;;
                --jobs) jobs=$2 ;;
                --toolchain) toolchain=$2 ;;
                --zig) zig=$2 ;;
                --max-glibc) maxGlibc=$2 ;;
                --abi-only) binary=$2 ;;
            esac
            shift 2 ;;
        *) InvalidArgument 'Unknown option' ;;
    esac
done
[[ $maxGlibc =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || InvalidArgument 'Expected major.minor or major.minor.patch for glibc'
[[ $jobs =~ ^[1-9][0-9]*$ ]] || InvalidArgument 'Expected a positive job count'
if [[ -n $toolchain ]]; then
    [[ -f $toolchain && -z $binary ]] || InvalidArgument 'Expected an existing toolchain file in build mode'
    toolchain=$(cd -- "$(dirname -- "$toolchain")" && printf '%s/%s\n' "$(pwd -P)" "$(basename -- "$toolchain")")
fi
if [[ -n $zig ]]; then
    [[ -z $toolchain && -z $binary && $(uname -m) == x86_64 ]] ||
        InvalidArgument 'Use --zig alone in x86-64 build mode'
    zig=$(command -v -- "$zig") || InvalidArgument 'Zig compiler not found'
    [[ -f $zig && -x $zig && $zig != *';'* ]] || InvalidArgument 'Expected a Zig executable'
    zig=$(cd -- "$(dirname -- "$zig")" && printf '%s/%s\n' "$(pwd -P)" "$(basename -- "$zig")")
fi

stage=prepare
if [[ $(uname -s) != Linux ]]; then
    ReportFailure linux-compat.requires-linux 1 'The compatibility build requires Linux'
    exit 1
fi
mkdir -p -- "$buildDir"
buildDir=$(cd -- "$buildDir" && pwd -P)
export NGB_LOG_DIR="$buildDir/launcher-logs"

if [[ -z $binary ]]; then
    stage=configure
    tclsh=$(command -v tclsh) || {
        ReportFailure linux-compat.tclsh-unavailable 1 'tclsh is required for compatibility tests'
        exit 1
    }
    cmakeOptions=(-DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_TESTS=ON -DNGB_STATIC_LIBSTDCPP=ON "-DNGB_TCLSH=$tclsh")
    if [[ -n $toolchain ]]; then
        cmakeOptions+=("-DCMAKE_TOOLCHAIN_FILE=$toolchain")
    elif [[ -n $zig ]]; then
        export ZIG_GLOBAL_CACHE_DIR="$buildDir/zig-cache" ZIG_LOCAL_CACHE_DIR="$buildDir/zig-local"
        cmakeOptions+=("-DCMAKE_C_COMPILER=$zig;cc;-target;x86_64-linux-gnu.2.17"
                      "-DCMAKE_CXX_COMPILER=$zig;c++;-target;x86_64-linux-gnu.2.17"
                      "-DCMAKE_USER_MAKE_RULES_OVERRIDE=$projectDir/native/cmake/zig_compat.cmake")
    fi
    cmake -S "$projectDir" -B "$buildDir" "${cmakeOptions[@]}"
    stage=build
    cmake --build "$buildDir" --parallel "$jobs"
    binary="$buildDir/native/ngb"
    runTests=1
else
    runTests=0
fi

stage=abi
LC_ALL=C readelf --wide --version-info -- "$binary" > "$buildDir/version-info.txt"
LC_ALL=C readelf --wide --dynamic -- "$binary" > "$buildDir/dynamic-dependencies.txt"
LC_ALL=C objdump -T -- "$binary" > "$buildDir/dynamic-symbols.txt"

if ! LC_ALL=C awk -v maximum="$maxGlibc" '
    function newer(a, b,   aa, bb, i) {
        split(a, aa, ".")
        split(b, bb, ".")
        for (i = 1; i <= 3; i++) {
            if (aa[i] + 0 != bb[i] + 0) return aa[i] + 0 > bb[i] + 0
        }
        return 0
    }
    function rejected(version,   numeric) {
        if (version ~ /^(GLIBCXX|CXXABI|GCC)_/) return "linux-compat.dynamic-cxx-runtime"
        if (version !~ /^GLIBC_/) return ""
        numeric = substr(version, 7)
        if (numeric !~ /^[0-9]+\.[0-9]+(\.[0-9]+)?$/ || newer(numeric, maximum)) {
            return "linux-compat.glibc-too-new"
        }
        return ""
    }
    function report(code, version, symbol) {
        failures++
        if (failures <= 20) {
            printf "operation=release.linux-compat code=%s symbol=%s version=%s maximum=%s\n", code, symbol, version, maximum > "/dev/stderr"
        }
    }
    FILENAME == ARGV[1] {
        if (/^Version needs section/) needs = 1
        if (needs && $2 == "Name:") {
            version = $3
            if (version ~ /^GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?$/) {
                numeric = substr(version, 7)
                if (highest == "" || newer(numeric, highest)) highest = numeric
            }
            code = rejected(version)
            if (code != "") pending[version] = code
        }
        next
    }
    FILENAME == ARGV[2] {
        if ($2 == "(NEEDED)" && $NF ~ /^\[lib(stdc\+\+|c\+\+|c\+\+abi|gcc_s)\.so([.]|\])/) {
            report("linux-compat.dynamic-cxx-runtime", "DT_NEEDED", $NF)
        } else if ($2 == "(NEEDED)" && $NF !~ /^\[(lib(c|m|pthread|dl|rt)|ld-linux[-a-zA-Z0-9_]*)\.so([.]|\])/) {
            report("linux-compat.unexpected-runtime", "DT_NEEDED", $NF)
        }
        next
    }
    /\*UND\*/ {
        version = $(NF - 1)
        gsub(/[()]/, "", version)
        code = rejected(version)
        if (code != "") {
            report(code, version, $NF)
            delete pending[version]
        }
    }
    END {
        for (version in pending) report(pending[version], version, "version-requirement")
        if (highest == "") report("linux-compat.missing-glibc-evidence", "unknown", "version-requirement")
        if (failures > 0) {
            printf "Found %d incompatible ABI requirements (first 20 shown).\n", failures > "/dev/stderr"
            exit 1
        }
        printf "Highest required glibc version: %s (ceiling %s). No dynamic C++ or GCC runtime requirements.\n", highest, maximum
    }
' "$buildDir/version-info.txt" "$buildDir/dynamic-dependencies.txt" "$buildDir/dynamic-symbols.txt"; then
    ReportFailure linux-compat.abi-rejected 1 'See incompatible symbol requirements above'
    exit 1
fi

if [[ $runTests == 1 ]]; then
    stage=ctest
    (cd -- "$buildDir" && ctest --output-on-failure) | tee "$buildDir/ctest.log"

    stage=standalone
    python=$(command -v python3)
    runtimeDir=$(mktemp -d "$buildDir/standalone.XXXXXXXX")
    cp -- "$binary" "$runtimeDir/ngb"
    mkdir -- "$runtimeDir/empty-path"
    (
        cd -- "$runtimeDir"
        export PATH="$runtimeDir/empty-path"
        unset LD_LIBRARY_PATH LD_PRELOAD
        ./ngb --help > help.log
        ./ngb --licenses > licenses.log
        licenses=$(<licenses.log)
        [[ $licenses == *QUICKJS-NG-LICENSE.txt* && $licenses == *ZLIB-LICENSE.txt* ]]
        "$python" "$projectDir/tests/e2e/native_launcher_e2e.py" ./ngb "$projectDir"
        "$tclsh" "$projectDir/tests/e2e/native_launcher_tcl.test.tcl" "$runtimeDir/ngb" "$projectDir/tools/eda/ngb.tcl"
    ) 2>&1 | tee "$buildDir/standalone.log"
    printf 'Compatibility test evidence: %s\n' "$buildDir"
fi
