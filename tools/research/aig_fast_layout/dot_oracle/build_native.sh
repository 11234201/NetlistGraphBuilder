#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
  printf '%s\n' 'Usage: build_native.sh GRAPHVIZ_16_1_SOURCE BUILD_DIRECTORY' >&2
  exit 2
fi
source_dir=$(realpath "$1")
build_dir=$(realpath -m "$2")
adapter_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$build_dir" in /home/wzh/my_code/*) ;; *) printf '%s\n' 'Build directory must be under /home/wzh/my_code' >&2; exit 2 ;; esac
test -f "$source_dir/configure"
test -f "$source_dir/lib/dotgen/dotinit.c"
mkdir -p "$build_dir"
cd "$build_dir"
log_dir="logs/native-build-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p logs
mkdir "$log_dir"
"$source_dir/configure" --disable-shared --enable-static --disable-ltdl --disable-swig --disable-tcl --disable-man-pdfs \
  --without-x --without-pangocairo --without-freetype2 --without-gts --without-sfdp --without-smyrna --without-qt \
  --without-libgd --without-webp --without-gdk --without-gdk-pixbuf --without-gtk --without-gtkgl --without-gtkglext \
  --without-glade --without-lasi --without-rsvg --without-poppler --without-ghostscript --without-devil --without-glut \
  --without-aalib --without-ortho --without-digcola --without-ipsepcola > "$log_dir/configure.log" 2>&1
make -j4 -C lib > "$log_dir/build.log" 2>&1
make -j4 -C plugin/core >> "$log_dir/build.log" 2>&1
make -j4 -C plugin/dot_layout >> "$log_dir/build.log" 2>&1
cc -std=c11 -O2 -Wall -Wextra -I. -I"$source_dir/lib" -I"$source_dir/lib/common" \
  -I"$source_dir/lib/cgraph" -I"$source_dir/lib/cdt" -I"$source_dir/lib/pathplan" -I"$source_dir/lib/gvc" \
  "$adapter_dir/oracle.c" -o dot_phase_oracle -Wl,--start-group \
  plugin/dot_layout/.libs/libgvplugin_dot_layout.a plugin/core/.libs/libgvplugin_core.a \
  lib/gvc/.libs/libgvc.a lib/xdot/.libs/libxdot.a lib/cgraph/.libs/libcgraph.a \
  lib/cdt/.libs/libcdt.a lib/pathplan/.libs/libpathplan.a -Wl,--end-group -lexpat -lz -lm > "$log_dir/adapter_build.log" 2>&1
sha256sum dot_phase_oracle "$adapter_dir/oracle.c" > "$log_dir/adapter.sha256"
printf '%s\n' "$build_dir/dot_phase_oracle"
