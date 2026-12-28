# EXTERNAL_MODULES takes quickjs-<name>.module.cmake paths next to plain names.
#
#   cmake -P tests/cmake/external-module-sidecars.cmake
include(${CMAKE_CURRENT_LIST_DIR}/../../cmake/qjsm.cmake)

set(_dir "${CMAKE_CURRENT_BINARY_DIR}/external-module-sidecars")
file(WRITE "${_dir}/libquickjs-one.a" "")
file(WRITE "${_dir}/quickjs-one.module.cmake"
     "set(one_MODULE_LIBRARY \"${_dir}/libquickjs-one.a\")\nset(one_MODULE \"${_dir}/libquickjs-one.a;m\")\n")

set(EXTERNAL_MODULES plain "${_dir}/quickjs-one.module.cmake")
qjsm_external_sidecars()

if(NOT EXTERNAL_MODULES STREQUAL "plain;one")
  message(FATAL_ERROR "EXTERNAL_MODULES: ${EXTERNAL_MODULES}")
endif()
if(NOT one_MODULE STREQUAL "${_dir}/libquickjs-one.a;m")
  message(FATAL_ERROR "one_MODULE: ${one_MODULE}")
endif()
file(REMOVE_RECURSE "${_dir}")
