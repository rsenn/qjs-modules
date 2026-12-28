# cmake -P: every terminal/ module a lib/ file imports is in its <name>_MODULES list,
# qjsc fails on a fresh compile otherwise
set(_top "${CMAKE_CURRENT_LIST_DIR}/../..")
file(READ "${_top}/cmake/qjsm.cmake" _src)
file(GLOB_RECURSE _files RELATIVE "${_top}/lib" "${_top}/lib/*.js")

foreach(_file IN LISTS _files)
  string(REGEX REPLACE "\\.js$" "" _name "${_file}")
  string(REGEX REPLACE "[/-]" "_" _name "${_name}")

  if(NOT _src MATCHES "set\\(${_name}_MODULES ([^)]*)\\)")
    continue()
  endif()
  separate_arguments(_listed UNIX_COMMAND "${CMAKE_MATCH_1}")

  file(STRINGS "${_top}/lib/${_file}" _imports REGEX "^import .* from 'terminal/")
  foreach(_line IN LISTS _imports)
    string(REGEX REPLACE ".* from '([^']+)'.*" "\\1" _mod "${_line}")
    if(NOT _mod IN_LIST _listed)
      message(SEND_ERROR "lib/${_file} imports ${_mod}, ${_name}_MODULES does not list it")
    endif()
  endforeach()
endforeach()
