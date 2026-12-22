# CMake's Linux ABI probe already invokes the compiler driver with -v.
# Zig 0.13 rejects the additional GNU ld-specific -Wl,-v argument.
set(CMAKE_C_VERBOSE_LINK_FLAG "")
set(CMAKE_CXX_VERBOSE_LINK_FLAG "")
