if (NOT DEFINED NGB_OUTPUT OR NOT DEFINED NGB_SOURCE_ROOT)
    message(FATAL_ERROR "NGB_OUTPUT and NGB_SOURCE_ROOT are required")
endif()

if (NOT DEFINED NGB_ASSET_MANIFEST OR NOT DEFINED NGB_GZIP_EXECUTABLE)
    message(FATAL_ERROR "NGB_ASSET_MANIFEST and NGB_GZIP_EXECUTABLE are required")
endif()
file(STRINGS "${NGB_ASSET_MANIFEST}" NGB_ASSETS ENCODING UTF-8)

get_filename_component(NGB_OUTPUT_DIR "${NGB_OUTPUT}" DIRECTORY)
file(MAKE_DIRECTORY "${NGB_OUTPUT_DIR}")
file(WRITE "${NGB_OUTPUT}"
"#include \"embedded_assets.hpp\"\n\n"
"namespace ngb {\n\n")

set(NGB_INDEX 0)
foreach (NGB_ASSET IN LISTS NGB_ASSETS)
    if (NOT EXISTS "${NGB_ASSET}")
        message(FATAL_ERROR "Embedded asset does not exist: ${NGB_ASSET}")
    endif()

    file(RELATIVE_PATH NGB_ROUTE "${NGB_SOURCE_ROOT}" "${NGB_ASSET}")
    string(REPLACE "\\" "/" NGB_ROUTE "${NGB_ROUTE}")
    file(READ "${NGB_ASSET}" NGB_HEX HEX)
    file(SHA256 "${NGB_ASSET}" NGB_ETAG)
    string(REGEX REPLACE "([0-9A-Fa-f][0-9A-Fa-f])" "0x\\1," NGB_BYTES "${NGB_HEX}")
    set(NGB_GZIP_FILE "${NGB_OUTPUT_DIR}/asset_${NGB_INDEX}.gz")
    execute_process(COMMAND "${NGB_GZIP_EXECUTABLE}" -n -c -- "${NGB_ASSET}"
        OUTPUT_FILE "${NGB_GZIP_FILE}" RESULT_VARIABLE NGB_GZIP_RESULT ERROR_VARIABLE NGB_GZIP_ERROR)
    if (NOT NGB_GZIP_RESULT EQUAL 0)
        message(FATAL_ERROR "Could not compress ${NGB_ROUTE}: ${NGB_GZIP_ERROR}")
    endif()
    file(READ "${NGB_GZIP_FILE}" NGB_GZIP_HEX HEX)
    file(SHA256 "${NGB_GZIP_FILE}" NGB_GZIP_ETAG)
    string(REGEX REPLACE "([0-9A-Fa-f][0-9A-Fa-f])" "0x\\1," NGB_GZIP_BYTES "${NGB_GZIP_HEX}")

    file(APPEND "${NGB_OUTPUT}"
        "static const unsigned char ngb_asset_${NGB_INDEX}[] = {\n"
        "${NGB_BYTES}\n"
        "};\n\n"
        "static const unsigned char ngb_asset_gzip_${NGB_INDEX}[] = {\n"
        "${NGB_GZIP_BYTES}\n"
        "};\n\n")
    file(APPEND "${NGB_OUTPUT}"
        "static const EmbeddedAsset ngb_asset_record_${NGB_INDEX} = {\n"
        "    \"${NGB_ROUTE}\",\n"
        "    ngb_asset_${NGB_INDEX},\n"
        "    sizeof(ngb_asset_${NGB_INDEX}),\n"
        "    ngb_asset_gzip_${NGB_INDEX}, sizeof(ngb_asset_gzip_${NGB_INDEX}),\n"
        "    \"\\\"${NGB_ETAG}\\\"\", \"\\\"${NGB_GZIP_ETAG}\\\"\"\n"
        "};\n\n")
    math(EXPR NGB_INDEX "${NGB_INDEX} + 1")
endforeach()

file(APPEND "${NGB_OUTPUT}" "static const EmbeddedAsset ngb_assets[] = {\n")
if (NGB_INDEX GREATER 0)
    math(EXPR NGB_LAST "${NGB_INDEX} - 1")
    foreach (NGB_RECORD RANGE 0 ${NGB_LAST})
        file(APPEND "${NGB_OUTPUT}" "    ngb_asset_record_${NGB_RECORD},\n")
    endforeach()
endif()
file(APPEND "${NGB_OUTPUT}"
    "};\n\n"
    "const EmbeddedAsset* findEmbeddedAsset(const std::string& route) {\n"
    "    for (std::size_t index = 0; index < sizeof(ngb_assets) / sizeof(ngb_assets[0]); ++index) {\n"
    "        if (route == ngb_assets[index].route) return &ngb_assets[index];\n"
    "    }\n"
    "    return 0;\n"
    "}\n\n"
    "}  // namespace ngb\n")
