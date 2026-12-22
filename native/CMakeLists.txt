cmake_minimum_required(VERSION 3.16)

project(netlist_graph_builder_native LANGUAGES CXX)

find_package(Threads REQUIRED)
find_program(NGB_GZIP_EXECUTABLE NAMES gzip)
if (NOT NGB_GZIP_EXECUTABLE)
    message(FATAL_ERROR "gzip is required at build time to precompress offline HTTP assets")
endif()

get_filename_component(NGB_SOURCE_ROOT "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)
set(NGB_GENERATED_DIR "${CMAKE_CURRENT_BINARY_DIR}/generated")
set(NGB_ASSET_CPP "${NGB_GENERATED_DIR}/embedded_assets.cpp")

file(GLOB_RECURSE NGB_SOURCE_ASSETS CONFIGURE_DEPENDS
    "${NGB_SOURCE_ROOT}/src/*.css"
    "${NGB_SOURCE_ROOT}/src/*.js")

set(NGB_ASSETS
    "${NGB_SOURCE_ROOT}/index.html"
    "${NGB_SOURCE_ROOT}/styles.css"
    "${NGB_SOURCE_ROOT}/src/contracts/workbench_commands.json"
    "${NGB_SOURCE_ROOT}/src/infer/builtin_cell_catalog_notice.txt"
    "${NGB_SOURCE_ROOT}/native/vendor/nlohmann/LICENSE.txt"
    ${NGB_SOURCE_ASSETS}
    "${NGB_SOURCE_ROOT}/vendor/elkjs-0.11.1/lib/elk.bundled.js"
    "${NGB_SOURCE_ROOT}/vendor/elkjs-0.11.1/LICENSE.md"
    "${NGB_SOURCE_ROOT}/vendor/graphviz/viz.js"
    "${NGB_SOURCE_ROOT}/vendor/graphviz/manifest.json"
    "${NGB_SOURCE_ROOT}/vendor/graphviz/README.md"
    "${NGB_SOURCE_ROOT}/vendor/graphviz/VIZ-LICENSE.txt"
    "${NGB_SOURCE_ROOT}/vendor/graphviz/GRAPHVIZ-LICENSE.txt"
    "${NGB_SOURCE_ROOT}/vendor/graphviz/EXPAT-LICENSE.txt")
list(SORT NGB_ASSETS)
set(NGB_ASSET_MANIFEST "${CMAKE_CURRENT_BINARY_DIR}/asset_manifest.txt")
string(REPLACE ";" "\n" NGB_ASSET_MANIFEST_CONTENT "${NGB_ASSETS}")
file(GENERATE OUTPUT "${NGB_ASSET_MANIFEST}" CONTENT "${NGB_ASSET_MANIFEST_CONTENT}\n")

add_custom_command(
    OUTPUT "${NGB_ASSET_CPP}"
    COMMAND ${CMAKE_COMMAND}
        "-DNGB_OUTPUT=${NGB_ASSET_CPP}"
        "-DNGB_SOURCE_ROOT=${NGB_SOURCE_ROOT}"
        "-DNGB_ASSET_MANIFEST=${NGB_ASSET_MANIFEST}"
        "-DNGB_GZIP_EXECUTABLE=${NGB_GZIP_EXECUTABLE}"
        -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_assets.cmake"
    DEPENDS ${NGB_ASSETS} "${NGB_ASSET_MANIFEST}"
            "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_assets.cmake"
    VERBATIM
)
add_custom_target(ngb-embedded-assets DEPENDS "${NGB_ASSET_CPP}")

add_executable(ngb
    launcher/main.cpp
    launcher/embedded_assets.hpp
    launcher/ProcessGuard.h
    launcher/TerminalLog.h
    launcher/LogRetention.h
    launcher/HttpRepresentation.h
    "${NGB_ASSET_CPP}"
)
add_dependencies(ngb ngb-embedded-assets)

target_compile_features(ngb PRIVATE cxx_std_17)
set_target_properties(ngb PROPERTIES CXX_STANDARD 17 CXX_STANDARD_REQUIRED YES CXX_EXTENSIONS NO)
target_compile_definitions(ngb PRIVATE _FILE_OFFSET_BITS=64)
target_include_directories(ngb PRIVATE launcher)
target_link_libraries(ngb PRIVATE Threads::Threads)

option(NGB_FILE_IR "Embed the experimental offline file parser" OFF)
if (NGB_FILE_IR)
    enable_language(C)
    include(cmake/file_ir.cmake)
endif()

option(NGB_STATIC_LIBSTDCPP "Statically link the C++ and GCC runtimes into ngb" OFF)
if (CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_compile_definitions(ngb PRIVATE NGB_LINUX=1)
    if (NGB_STATIC_LIBSTDCPP)
        target_link_options(ngb PRIVATE -static-libstdc++ -static-libgcc)
    endif()
else()
    message(FATAL_ERROR "The native launcher currently supports Linux only")
endif()

include(GNUInstallDirs)
option(NGB_INSTALL "Install ngb and its EDA shell helpers" ON)
set(NGB_INSTALL_BINDIR "${CMAKE_INSTALL_BINDIR}" CACHE STRING "ngb installation directory")
set(NGB_INSTALL_DATADIR "${CMAKE_INSTALL_DATADIR}/netlist_graph_builder" CACHE STRING "ngb shell helper directory")
if (NGB_INSTALL)
    install(TARGETS ngb RUNTIME DESTINATION "${NGB_INSTALL_BINDIR}")
    install(FILES "${NGB_SOURCE_ROOT}/tools/eda/ngb.tcl" "${NGB_SOURCE_ROOT}/tools/eda/ngb_shell.py"
        DESTINATION "${NGB_INSTALL_DATADIR}")
endif()

option(NGB_BUILD_TESTS "Build native launcher smoke tests" OFF)
if (NGB_BUILD_TESTS)
    enable_testing()
    add_executable(ngb-log-retention-test "${NGB_SOURCE_ROOT}/tests/native/LogRetentionTest.cpp")
    target_compile_features(ngb-log-retention-test PRIVATE cxx_std_11)
    target_include_directories(ngb-log-retention-test PRIVATE launcher)
    target_link_options(ngb-log-retention-test PRIVATE "-Wl,--wrap=readdir" "-Wl,--wrap=unlink")
    add_test(NAME ngb-log-retention COMMAND ngb-log-retention-test)
    add_executable(ngb-workbench-jobs-test "${NGB_SOURCE_ROOT}/tests/native/WorkbenchJobsTest.cpp")
    if (NGB_FILE_IR)
        target_compile_definitions(ngb-workbench-jobs-test PRIVATE NGB_FILE_IR=1)
    endif()
    target_compile_features(ngb-workbench-jobs-test PRIVATE cxx_std_17)
    target_include_directories(ngb-workbench-jobs-test PRIVATE launcher)
    target_link_libraries(ngb-workbench-jobs-test PRIVATE Threads::Threads)
    target_link_options(ngb-workbench-jobs-test PRIVATE "-Wl,--wrap=open" "-Wl,--wrap=read" "-Wl,--wrap=pread" "-Wl,--wrap=fsync")
    add_test(NAME ngb-workbench-jobs COMMAND ngb-workbench-jobs-test "${NGB_SOURCE_ROOT}/src/contracts/workbench_commands.json")
    set_tests_properties(ngb-workbench-jobs PROPERTIES TIMEOUT 20)
    add_executable(ngb-workbench-events-test "${NGB_SOURCE_ROOT}/tests/native/WorkbenchEventsTest.cpp")
    target_compile_features(ngb-workbench-events-test PRIVATE cxx_std_17)
    target_include_directories(ngb-workbench-events-test PRIVATE launcher)
    target_link_libraries(ngb-workbench-events-test PRIVATE Threads::Threads)
    add_test(NAME ngb-workbench-events COMMAND ngb-workbench-events-test)
    add_executable(ngb-provider-proxy-test "${NGB_SOURCE_ROOT}/tests/native/ProviderProxyTest.cpp")
    target_compile_features(ngb-provider-proxy-test PRIVATE cxx_std_17)
    target_include_directories(ngb-provider-proxy-test PRIVATE launcher)
    target_link_libraries(ngb-provider-proxy-test PRIVATE Threads::Threads)
    add_test(NAME ngb-provider-proxy COMMAND ngb-provider-proxy-test)
    add_test(
        NAME ngb-help
        COMMAND ngb --help)
    add_test(
        NAME ngb-licenses
        COMMAND ngb --licenses)
    find_package(Python3 3.6 REQUIRED COMPONENTS Interpreter)
    add_test(NAME ngb-integration
        COMMAND "${Python3_EXECUTABLE}" "${NGB_SOURCE_ROOT}/tests/e2e/native_launcher_e2e.py"
            "$<TARGET_FILE:ngb>" "${NGB_SOURCE_ROOT}")
    set_tests_properties(ngb-integration PROPERTIES TIMEOUT 60)
    add_test(NAME ngb-cmake
        COMMAND "${Python3_EXECUTABLE}" "${NGB_SOURCE_ROOT}/tests/e2e/native_cmake_e2e.py" "${NGB_SOURCE_ROOT}")
    set_tests_properties(ngb-cmake PROPERTIES TIMEOUT 120)
    find_program(NGB_TCLSH tclsh)
    if (NGB_TCLSH)
        add_test(NAME ngb-tcl
            COMMAND "${NGB_TCLSH}" "${NGB_SOURCE_ROOT}/tests/e2e/native_launcher_tcl.test.tcl"
                "$<TARGET_FILE:ngb>" "${NGB_SOURCE_ROOT}/tools/eda/ngb.tcl")
        set_tests_properties(ngb-tcl PROPERTIES TIMEOUT 30)
        add_test(NAME ngb-shell
            COMMAND "${CMAKE_COMMAND}" -E env "NGB_TCLSH=${NGB_TCLSH}"
                "${Python3_EXECUTABLE}" -B "${NGB_SOURCE_ROOT}/tests/e2e/ngb_tcl_shell_e2e.py" "$<TARGET_FILE:ngb>")
        set_tests_properties(ngb-shell PROPERTIES TIMEOUT 30)
    else()
        message(STATUS "tclsh not found: ngb-tcl and ngb-shell tests are unavailable")
    endif()
endif()
