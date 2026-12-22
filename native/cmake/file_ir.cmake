# Development builds explicitly opt in and provide pinned, local sources.
# Only the build machine needs Node. Both C libraries are linked into ngb.
set(NGB_QUICKJS_DIR "" CACHE PATH "QuickJS-ng v0.12.0 checkout")
set(NGB_ZLIB_DIR "" CACHE PATH "zlib v1.3.2 checkout")
find_program(NGB_BUILD_NODE node)
if (NOT NGB_BUILD_NODE OR NOT EXISTS "${NGB_QUICKJS_DIR}/quickjs.c" OR NOT EXISTS "${NGB_ZLIB_DIR}/inflate.c")
    message(FATAL_ERROR "NGB_FILE_IR needs build-time Node, NGB_QUICKJS_DIR and NGB_ZLIB_DIR")
endif()
set(irDir "${CMAKE_CURRENT_SOURCE_DIR}/file_ir")
set(irBuild "${CMAKE_CURRENT_BINARY_DIR}/file_ir")
set(irGenerator "${NGB_SOURCE_ROOT}/tools/build_file_ir_runtime.mjs")
add_custom_command(
    OUTPUT "${irBuild}/parser_modules.h"
    COMMAND "${CMAKE_COMMAND}" -E env "NGB_QUICKJS_DIR=${NGB_QUICKJS_DIR}" "NGB_ZLIB_DIR=${NGB_ZLIB_DIR}"
        "${NGB_BUILD_NODE}" "${irGenerator}" "${irBuild}" --embed-only
    DEPENDS "${irGenerator}" "${irDir}/parse_input.js" "${irDir}/parse_text.js" "${NGB_SOURCE_ROOT}/tools/module_graph.mjs"
        "${NGB_QUICKJS_DIR}/LICENSE" "${NGB_ZLIB_DIR}/LICENSE" ${NGB_SOURCE_ASSETS}
    VERBATIM)
set(irSources "${irDir}/file_ir_runtime.c" "${irBuild}/parser_modules.h")
foreach (file quickjs cutils dtoa libregexp libunicode)
    list(APPEND irSources "${NGB_QUICKJS_DIR}/${file}.c")
endforeach()
foreach (file inflate inffast inftrees zutil crc32 adler32)
    list(APPEND irSources "${NGB_ZLIB_DIR}/${file}.c")
endforeach()
add_library(ngb-file-ir STATIC ${irSources})
target_compile_features(ngb-file-ir PRIVATE c_std_11)
target_compile_definitions(ngb-file-ir PRIVATE _GNU_SOURCE NGB_FILE_IR=1)
target_include_directories(ngb-file-ir PRIVATE "${irBuild}" "${NGB_QUICKJS_DIR}" "${NGB_ZLIB_DIR}")
target_compile_definitions(ngb PRIVATE NGB_FILE_IR=1)
target_link_libraries(ngb PRIVATE ngb-file-ir m)
