# WAMR (third_party/wamr) as a static library `wamr_vmlib`: classic interpreter, no WASI.
# A subdirectory so runtime_lib.cmake's global add_definitions() stay out of the parent.
cmake_minimum_required(VERSION 3.14)

<<<<<<< HEAD
set(WAMR_BUILD_PLATFORM linux)
set(WAMR_BUILD_TARGET X86_64)
=======
# platform and target follow the toolchain (CMAKE_SYSTEM_*), -D overrides them
if(NOT DEFINED WAMR_BUILD_PLATFORM)
  if(WIN32 AND NOT CYGWIN AND NOT MSYS)
    set(WAMR_BUILD_PLATFORM windows)
  elseif(CMAKE_SYSTEM_NAME MATCHES "^(Linux|Android|Darwin|FreeBSD)$")
    string(TOLOWER ${CMAKE_SYSTEM_NAME} WAMR_BUILD_PLATFORM)
  else()
    set(WAMR_BUILD_PLATFORM linux) # CYGWIN, MSYS, Cosmopolitan: POSIX layer
  endif()
endif()
if(NOT DEFINED WAMR_BUILD_TARGET)
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "^(arm64|aarch64)")
    set(WAMR_BUILD_TARGET AARCH64)
  elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^arm")
    set(WAMR_BUILD_TARGET ARM)
  elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^riscv64")
    set(WAMR_BUILD_TARGET RISCV64)
  elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^riscv32")
    set(WAMR_BUILD_TARGET RISCV32)
  elseif(CMAKE_SIZEOF_VOID_P EQUAL 8)
    set(WAMR_BUILD_TARGET X86_64)
  else()
    set(WAMR_BUILD_TARGET X86_32)
  endif()
endif()
# the ASM language is enabled without the toolchain's C target: assemble
# invokeNative_<arch>.s for the same target as the C sources
if(CMAKE_C_COMPILER_ID MATCHES "Clang" AND CMAKE_C_COMPILER_TARGET AND NOT CMAKE_ASM_FLAGS MATCHES "--target")
  set(CMAKE_ASM_FLAGS "${CMAKE_ASM_FLAGS} --target=${CMAKE_C_COMPILER_TARGET}")
endif()
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
set(WAMR_BUILD_INTERP 1)
set(WAMR_BUILD_FAST_INTERP 0)
set(WAMR_BUILD_AOT 0)
set(WAMR_BUILD_JIT 0)
set(WAMR_BUILD_LIBC_BUILTIN 1)
set(WAMR_BUILD_LIBC_WASI 0)
set(WAMR_BUILD_MULTI_MODULE 1)
set(WAMR_BUILD_BULK_MEMORY 1)
set(WAMR_BUILD_REF_TYPES 1)
<<<<<<< HEAD
=======
# always on: wasm setjmp/longjmp (wasi-sdk -wasm-enable-sjlj) lowers to EH opcodes.
# Needs the classic interpreter: unsupported with FAST_INTERP, AOT and JIT.
set(WAMR_BUILD_EXCE_HANDLING 1)
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
set(WAMR_ROOT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../third_party/wamr)

# runtime_lib.cmake prints its whole feature table; keep the one line that matters
if(NOT CMAKE_VERSION VERSION_LESS 3.17)
  set(CMAKE_MESSAGE_LOG_LEVEL WARNING)
endif()
include(${WAMR_ROOT_DIR}/build-scripts/runtime_lib.cmake)
unset(CMAKE_MESSAGE_LOG_LEVEL)
<<<<<<< HEAD
message(STATUS "WAMR: interpreter, no WASI")
=======

# PE targets assemble with GNU as: WAMR picks MASM (ml) for platform windows, or
# an ELF-only .s (.type, .note.GNU-stack) for the POSIX layer on MSYS/Cygwin
if(MINGW OR MSYS OR CYGWIN)
  set(_arch ${WAMR_ROOT_DIR}/core/iwasm/common/arch)
  if(WAMR_BUILD_TARGET STREQUAL "X86_32")
    file(READ ${_arch}/invokeNative_ia32.s _asm)
    string(REGEX REPLACE "[ \t]*\\.(type|size|section)[^\n]*\n" "" _asm "${_asm}")
    file(WRITE ${CMAKE_CURRENT_BINARY_DIR}/invokeNative_ia32_pe.s "${_asm}")
    set(_pe_asm ${CMAKE_CURRENT_BINARY_DIR}/invokeNative_ia32_pe.s)
  elseif(WAMR_BUILD_TARGET STREQUAL "X86_64")
    set(_pe_asm ${_arch}/invokeNative_mingw_x64.s) # Microsoft x64 ABI
  endif()
  if(_pe_asm)
    list(FILTER WAMR_RUNTIME_LIB_SOURCE EXCLUDE REGEX "invokeNative_(ia32|em64|em64_simd)\\.(s|asm)$")
    list(APPEND WAMR_RUNTIME_LIB_SOURCE ${_pe_asm})
  endif()
endif()
message(STATUS "WAMR: classic interpreter, exception handling, no WASI")
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c

add_library(wamr_vmlib STATIC ${WAMR_RUNTIME_LIB_SOURCE})
set_target_properties(wamr_vmlib PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_include_directories(wamr_vmlib PUBLIC ${WAMR_ROOT_DIR}/core/iwasm/include)
<<<<<<< HEAD
target_link_libraries(wamr_vmlib PUBLIC m pthread dl)
=======
if(WIN32 AND NOT CYGWIN AND NOT MSYS)
  target_link_libraries(wamr_vmlib PUBLIC ws2_32)
  # platform_internal.h typedefs SSIZE_T (long) to ssize_t (int on 32-bit MinGW)
  if(MINGW AND CMAKE_SIZEOF_VOID_P EQUAL 4)
    target_compile_options(wamr_vmlib PRIVATE -include ${CMAKE_CURRENT_SOURCE_DIR}/mingw-ssize.h)
  endif()
elseif(ANDROID)
  # pthread is part of bionic's libc, os_vprintf logs through liblog
  target_link_libraries(wamr_vmlib PUBLIC m dl log)
else()
  target_link_libraries(wamr_vmlib PUBLIC m pthread dl)
endif()
if(CYGWIN OR MSYS)
  # MAP_32BIT is a Linux flag, the code only tests it behind MMAP_MAP_32BIT
  target_compile_definitions(wamr_vmlib PRIVATE MAP_32BIT=0)
endif()
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
