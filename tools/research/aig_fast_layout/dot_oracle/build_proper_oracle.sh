#!/bin/sh
# Compile only the read-only diagnostic adapter; reuse existing upstream libs.
set -eu
if [ "$#" -ne 3 ]; then
  printf '%s\n' 'Usage: build_proper_oracle.sh GRAPHVIZ_SOURCE EXISTING_NATIVE_BUILD NEW_ADAPTER_DIRECTORY' >&2
  exit 2
fi
source_dir=$(realpath "$1")
library_dir=$(realpath "$2")
output_dir=$(realpath -m "$3")
adapter_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$output_dir" in /home/wzh/my_code/*) ;; *) printf '%s\n' 'Output must be under /home/wzh/my_code' >&2; exit 2 ;; esac
test -f "$source_dir/lib/dotgen/dotinit.c"
test -f "$library_dir/plugin/dot_layout/.libs/libgvplugin_dot_layout.a"
mkdir -p "$(dirname "$output_dir")"
mkdir "$output_dir"
cd "$library_dir"
cc -std=c11 -D_GNU_SOURCE -DAIG_ORACLE_PROPER -O2 -Wall -Wextra -I. -I"$source_dir/lib" -I"$source_dir/lib/common" \
  -I"$source_dir/lib/cgraph" -I"$source_dir/lib/cdt" -I"$source_dir/lib/pathplan" -I"$source_dir/lib/gvc" \
  "$adapter_dir/oracle.c" -o "$output_dir/dot_proper_oracle" -Wl,--wrap=dotneato_postprocess -Wl,--start-group \
  plugin/dot_layout/.libs/libgvplugin_dot_layout.a plugin/core/.libs/libgvplugin_core.a \
  lib/gvc/.libs/libgvc.a lib/xdot/.libs/libxdot.a lib/cgraph/.libs/libcgraph.a \
  lib/cdt/.libs/libcdt.a lib/pathplan/.libs/libpathplan.a -Wl,--end-group -lexpat -lz -lm > "$output_dir/build.log" 2>&1
sha256sum "$output_dir/dot_proper_oracle" "$adapter_dir/oracle.c" "$adapter_dir/proper_snapshot.h" \
  plugin/dot_layout/.libs/libgvplugin_dot_layout.a plugin/core/.libs/libgvplugin_core.a \
  lib/gvc/.libs/libgvc.a lib/xdot/.libs/libxdot.a lib/cgraph/.libs/libcgraph.a \
  lib/cdt/.libs/libcdt.a lib/pathplan/.libs/libpathplan.a > "$output_dir/build.sha256"
printf '%s\n' "$output_dir/dot_proper_oracle"
