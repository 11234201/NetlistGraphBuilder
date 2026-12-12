cmake_minimum_required(VERSION 3.16)
project(ngb_yosys_provider LANGUAGES CXX)

option(NGB_BUILD_YOSYS_PLUGIN "Build the optional Yosys host adapter" OFF)
option(NGB_PROVIDER_BUILD_TESTS "Build independent provider tests" ON)
set(NGB_SANITIZER "" CACHE STRING "Optional sanitizer: address,undefined or thread")
set(YOSYS_CONFIG "" CACHE FILEPATH "Path to the matching yosys-config")
set(YOSYS_INCLUDE_DIR "" CACHE PATH "SDK directory containing kernel/yosys.h")

find_package(Threads REQUIRED)
add_library(ngb_provider_core STATIC Provider.cpp SubgraphTracer.cpp LoopbackHttpServer.cpp)
target_compile_features(ngb_provider_core PUBLIC cxx_std_17)
target_include_directories(ngb_provider_core PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(ngb_provider_core PUBLIC Threads::Threads)
# The core is linked into the host module. Bind its inline implementation
# helpers locally while leaving the separate SDK entry target unchanged.
set_target_properties(ngb_provider_core PROPERTIES
  POSITION_INDEPENDENT_CODE ON VISIBILITY_INLINES_HIDDEN YES)
target_compile_options(ngb_provider_core PRIVATE -Wall -Wextra -Wpedantic)
if(NGB_SANITIZER)
  if(NOT NGB_SANITIZER MATCHES "^(address,undefined|thread)$")
    message(FATAL_ERROR "NGB_SANITIZER must be address,undefined or thread")
  endif()
  target_compile_options(ngb_provider_core PUBLIC "-fsanitize=${NGB_SANITIZER}" -fno-omit-frame-pointer)
  target_link_options(ngb_provider_core PUBLIC "-fsanitize=${NGB_SANITIZER}")
endif()

add_library(ngb_provider_snapshots STATIC SnapshotExtension.cpp)
target_link_libraries(ngb_provider_snapshots PUBLIC ngb_provider_core)
set_target_properties(ngb_provider_snapshots PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_compile_options(ngb_provider_snapshots PRIVATE -Wall -Wextra -Wpedantic)

if(NGB_PROVIDER_BUILD_TESTS)
  enable_testing()
  # Instrumenting the long-identity/metadata budget corpus is much slower than
  # the provider itself. Keep this separate from RPC cancellation measurements.
  set(ngb_test_timeout 30)
  if(NGB_SANITIZER)
    set(ngb_test_timeout 120)
  endif()
  foreach(test_name IN ITEMS CoreTests HttpTests EncodedQueryTests CatalogLockTests HierarchyTests)
    add_executable(ngb_${test_name} "tests/${test_name}.cpp")
    target_link_libraries(ngb_${test_name} PRIVATE ngb_provider_core)
    target_compile_options(ngb_${test_name} PRIVATE -Wall -Wextra -Wpedantic)
    add_test(NAME ${test_name} COMMAND ngb_${test_name})
    set_tests_properties(${test_name} PROPERTIES TIMEOUT ${ngb_test_timeout})
  endforeach()
  add_executable(ngb_SnapshotTests tests/SnapshotTests.cpp)
  target_link_libraries(ngb_SnapshotTests PRIVATE ngb_provider_snapshots)
  target_compile_options(ngb_SnapshotTests PRIVATE -Wall -Wextra -Wpedantic)
  add_test(NAME SnapshotTests COMMAND ngb_SnapshotTests)
  set_tests_properties(SnapshotTests PROPERTIES TIMEOUT ${ngb_test_timeout})
  if(NGB_SANITIZER)
    # Recoverable UBSan findings can otherwise leave a zero test exit code.
    get_property(ngb_tests DIRECTORY PROPERTY TESTS)
    set_tests_properties(${ngb_tests} PROPERTIES FAIL_REGULAR_EXPRESSION
      "runtime error:;ERROR: AddressSanitizer;ERROR: LeakSanitizer;WARNING: ThreadSanitizer")
  endif()
endif()

if(NGB_BUILD_YOSYS_PLUGIN)
  if(NOT YOSYS_CONFIG)
    find_program(YOSYS_CONFIG_FOUND NAMES yosys-config REQUIRED)
    set(YOSYS_CONFIG "${YOSYS_CONFIG_FOUND}")
  endif()
  execute_process(COMMAND "${YOSYS_CONFIG}" --cxxflags OUTPUT_VARIABLE yosys_flags
    OUTPUT_STRIP_TRAILING_WHITESPACE RESULT_VARIABLE yosys_config_result)
  if(NOT "${yosys_config_result}" STREQUAL "0")
    message(FATAL_ERROR "yosys-config --cxxflags failed")
  endif()
  if(NOT YOSYS_INCLUDE_DIR)
    get_filename_component(yosys_config_dir "${YOSYS_CONFIG}" DIRECTORY)
    find_path(YOSYS_SDK_ROOT kernel/yosys.h HINTS
      "${yosys_config_dir}" "${yosys_config_dir}/../share/yosys/include"
      /usr/local/share/yosys/include /usr/share/yosys/include)
    set(YOSYS_INCLUDE_DIR "${YOSYS_SDK_ROOT}")
  endif()
  if(NOT EXISTS "${YOSYS_INCLUDE_DIR}/kernel/yosys.h")
    message(FATAL_ERROR "Set YOSYS_INCLUDE_DIR to the matching SDK root (contains kernel/yosys.h)")
  endif()
  separate_arguments(yosys_flags UNIX_COMMAND "${yosys_flags}")
  list(FILTER yosys_flags EXCLUDE REGEX "^(-std=|-M[DPTQF]|-W|-O|-g)")
  # std::string/containers cross the host-adapter boundary. Apply the same
  # SDK ABI defines to the core and its consumers when building the plugin;
  # a standalone core build still needs no Yosys flags or SDK.
  target_compile_options(ngb_provider_core PUBLIC ${yosys_flags})
  add_library(ngb_provider MODULE YosysRtlilExtractor.cpp YosysPluginEntry.cpp)
  target_include_directories(ngb_provider SYSTEM PRIVATE "${YOSYS_INCLUDE_DIR}")
  target_compile_options(ngb_provider PRIVATE ${yosys_flags} -Wall -Wextra -Wpedantic)
  target_compile_features(ngb_provider PRIVATE cxx_std_17)
  target_link_libraries(ngb_provider PRIVATE ngb_provider_snapshots)
  set_target_properties(ngb_provider PROPERTIES PREFIX "" CXX_EXTENSIONS OFF)
endif()
