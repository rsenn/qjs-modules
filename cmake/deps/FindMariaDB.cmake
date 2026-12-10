# mariadb_fix_implib()
#
# Some 32-bit MinGW packages of libmariadb ship an import library that names the variadic functions
# stdcall style, _mysql_optionsv@0, while the compiler calls them cdecl, _mysql_optionsv, so linking
# fails with an undefined reference. When LIBMARIADB_LIBRARY is such a .dll.a, a corrected copy is made in
# the build tree with dlltool (same DLL, six names without the @n) and LIBMARIADB_LIBRARY points at it.
function(mariadb_fix_implib)
  if(NOT CMAKE_SYSTEM_NAME STREQUAL "Windows" OR NOT LIBMARIADB_LIBRARY MATCHES "\\.dll\\.a$" OR NOT EXISTS "${LIBMARIADB_LIBRARY}")
    return()
  endif()

  find_program(_MF_DLLTOOL NAMES ${CMAKE_DLLTOOL} dlltool)
  if(NOT CMAKE_NM OR NOT _MF_DLLTOOL)
    return()
  endif()

  execute_process(COMMAND ${CMAKE_NM} "${LIBMARIADB_LIBRARY}" OUTPUT_VARIABLE _MF_NM ERROR_QUIET)
  set(_MF_VARIADIC mariadb_get_infov mariadb_rpl_get_optionsv mariadb_rpl_optionsv mysql_get_optionv
                   mysql_load_plugin mysql_optionsv)
  set(_MF_DEF "")
  set(_MF_BAD FALSE)
  string(REGEX MATCHALL "[ \t]T _[^\n\r]+" _MF_SYMS "${_MF_NM}")
  foreach(_MF_SYM ${_MF_SYMS})
    string(REGEX REPLACE "^[ \t]T _" "" _MF_SYM "${_MF_SYM}")
    string(REGEX REPLACE "@[0-9]+$" "" _MF_NAME "${_MF_SYM}")
    if(_MF_NAME IN_LIST _MF_VARIADIC)
      if(NOT _MF_SYM STREQUAL _MF_NAME)
        set(_MF_BAD TRUE)
      endif()
      set(_MF_SYM "${_MF_NAME}")
    endif()
    string(APPEND _MF_DEF "${_MF_SYM}\n")
  endforeach()

  if(NOT _MF_BAD)
    return()
  endif()

  execute_process(COMMAND ${_MF_DLLTOOL} -I "${LIBMARIADB_LIBRARY}" OUTPUT_VARIABLE _MF_DLL ERROR_QUIET)
  string(STRIP "${_MF_DLL}" _MF_DLL)
  if(NOT _MF_DLL)
    return()
  endif()

  get_filename_component(_MF_NAME "${LIBMARIADB_LIBRARY}" NAME)
  set(_MF_DIR "${CMAKE_BINARY_DIR}/mariadb-implib")
  file(MAKE_DIRECTORY "${_MF_DIR}")
  file(WRITE "${_MF_DIR}/mariadb.def" "LIBRARY ${_MF_DLL}\nEXPORTS\n${_MF_DEF}")
  execute_process(COMMAND ${_MF_DLLTOOL} -k -d "${_MF_DIR}/mariadb.def" -D ${_MF_DLL} -l "${_MF_DIR}/${_MF_NAME}"
                  RESULT_VARIABLE _MF_RESULT ERROR_QUIET)
  if(_MF_RESULT EQUAL 0 AND EXISTS "${_MF_DIR}/${_MF_NAME}")
    message(STATUS "MariaDB import library had stdcall names for variadic functions, regenerated: ${_MF_DIR}/${_MF_NAME}")
    set(LIBMARIADB_LIBRARY "${_MF_DIR}/${_MF_NAME}" CACHE STRING "MariaDB client library" FORCE)
  endif()
endfunction(mariadb_fix_implib)

macro(find_mariadb)
  pkg_search_module(MARIADB mariadb libmariadb mysqlclient)

  link_directories(${LIBMARIADB_LIBRARY_DIR})

  if(pkgcfg_lib_MARIADB_mariadb)
    message(STATUS "MariaDB found by pkg-config")
    set(LIBMARIADB_LIBRARY "${pkgcfg_lib_MARIADB_mariadb}" CACHE STRING "MariaDB client library")
    unset(pkgcfg_lib_MARIADB_mariadb CACHE)
  else(pkgcfg_lib_MARIADB_mariadb)
    list(APPEND CMAKE_REQUIRED_LINK_DIRECTORIES "${LIBMARIADB_LIBRARY_DIR}")
    check_library_exists(mariadb mysql_init "${LIBMARIADB_LIBRARY_DIR}" HAVE_LIBMARIADB)
    message(STATUS "MariaDB found by directory search")

    if(HAVE_LIBMARIADB)
      set(LIBMARIADB_LIBRARY mariadb CACHE STRING "MariaDB client library")
    endif(HAVE_LIBMARIADB)
  endif(pkgcfg_lib_MARIADB_mariadb)

  if(NOT LIBMARIADB_LIBRARY_DIR)
    list(GET MARIADB_LIBRARY_DIRS 0 LIBMARIADB_LIBRARY_DIR)
  endif(NOT LIBMARIADB_LIBRARY_DIR)

  if(NOT LIBMARIADB_LIBRARY_DIR)
    if(LIBMARIADB_LIBRARY)
      string(REGEX REPLACE "/[^/]*\$" "" LIBMARIADB_LIBRARY_DIR "${LIBMARIADB_LIBRARY}")
    endif(LIBMARIADB_LIBRARY)
  endif(NOT LIBMARIADB_LIBRARY_DIR)

  if(NOT LIBMARIADB_LIBRARY)
    message(WARNING "No mariadb library")
  endif(NOT LIBMARIADB_LIBRARY)

  # Prefer the include directory pkg-config reports; the library-path
  # regex guess below is only a fallback for the non-pkg-config case.
  if(NOT LIBMARIADB_INCLUDE_DIR AND MARIADB_INCLUDE_DIRS)
    list(GET MARIADB_INCLUDE_DIRS 0 LIBMARIADB_INCLUDE_DIR)
  endif(NOT LIBMARIADB_INCLUDE_DIR AND MARIADB_INCLUDE_DIRS)

  if(NOT LIBMARIADB_INCLUDE_DIR)
    if(LIBMARIADB_LIBRARY_DIR)
      string(REGEX REPLACE "/lib.*" "/include" LIBMARIADB_INCLUDE_DIR "${LIBMARIADB_LIBRARY_DIR}")
    endif(LIBMARIADB_LIBRARY_DIR)
  endif(NOT LIBMARIADB_INCLUDE_DIR)

  if(NOT LIBMARIADB_INCLUDE_DIR)
    if(LIBMARIADB_LIBRARY)
      string(REGEX REPLACE "/lib.*" "/include" LIBMARIADB_INCLUDE_DIR "${LIBMARIADB_LIBRARY}")
    endif(LIBMARIADB_LIBRARY)
  endif(NOT LIBMARIADB_INCLUDE_DIR)

  # Neither pkg-config nor the library path gave a usable directory (Termux:
  # bare library name, header in <prefix>/include/mariadb): search the prefixes.
  if(NOT LIBMARIADB_INCLUDE_DIR OR NOT EXISTS "${LIBMARIADB_INCLUDE_DIR}")
    unset(LIBMARIADB_INCLUDE_DIR)
    unset(LIBMARIADB_INCLUDE_DIR CACHE)
    find_path(LIBMARIADB_MYSQL_H_DIR mysql.h HINTS "${CMAKE_INSTALL_PREFIX}/include" "${CMAKE_PREFIX_PATH}/include"
              "$ENV{PREFIX}/include" PATH_SUFFIXES mariadb mysql)
    if(LIBMARIADB_MYSQL_H_DIR)
      set(LIBMARIADB_INCLUDE_DIR "${LIBMARIADB_MYSQL_H_DIR}")
    endif(LIBMARIADB_MYSQL_H_DIR)
  endif(NOT LIBMARIADB_INCLUDE_DIR OR NOT EXISTS "${LIBMARIADB_INCLUDE_DIR}")

  if(LIBMARIADB_INCLUDE_DIR)
    if(NOT EXISTS "${LIBMARIADB_INCLUDE_DIR}/mysql.h")
      if(EXISTS "${LIBMARIADB_INCLUDE_DIR}/mariadb" AND EXISTS "${LIBMARIADB_INCLUDE_DIR}/mariadb/mysql.h")
        set(LIBMARIADB_INCLUDE_DIR "${LIBMARIADB_INCLUDE_DIR}/mariadb")
      endif()
    endif()

    if(EXISTS "${LIBMARIADB_INCLUDE_DIR}")
      set(LIBMARIADB_INCLUDE_DIR "${LIBMARIADB_INCLUDE_DIR}" CACHE PATH "MariaDB client include directory")
    else(EXISTS "${LIBMARIADB_INCLUDE_DIR}")
      unset(LIBMARIADB_INCLUDE_DIR)
    endif(EXISTS "${LIBMARIADB_INCLUDE_DIR}")

    message(STATUS "MariaDB include dir: ${LIBMARIADB_INCLUDE_DIR}")
  endif(LIBMARIADB_INCLUDE_DIR)

  mariadb_fix_implib()

  if(LIBMARIADB_LIBRARY)
    list(APPEND QUICKJS_MODULES mysql)

    unset(MARIADB_LDFLAGS)
    set(mysql_LIBRARIES ${LIBMARIADB_LIBRARY})
    set(mysql_LINK_DIRECTORIES ${LIBMARIADB_LIBRARY_DIR})

    list(APPEND CMAKE_REQUIRED_INCLUDES "${LIBMARIADB_INCLUDE_DIR}")
    check_include_def(mysql.h)

    if(HAVE_MYSQL_H OR EXISTS "${LIBMARIADB_INCLUDE_DIR}")
      include_directories(${LIBMARIADB_INCLUDE_DIR})
    endif()

    list(APPEND CMAKE_REQUIRED_LIBRARIES "${LIBMARIADB_LIBRARY}")
    list(APPEND CMAKE_REQUIRED_LINK_DIRECTORIES "${LIBMARIADB_LIBRARY_DIR}")

    check_function_exists(mysql_optionsv HAVE_MYSQL_OPTIONSV)
    check_function_exists(mysql_real_query_start HAVE_MYSQL_REAL_QUERY_START)

    if(HAVE_MYSQL_REAL_QUERY_START)
      set(LIBMARIADB_HAVE_ASYNC_FUNCTIONS TRUE)
    endif(HAVE_MYSQL_REAL_QUERY_START)

    list(REMOVE_ITEM CMAKE_REQUIRED_LIBRARIES "${LIBMARIADB_LIBRARY}")
    list(REMOVE_ITEM CMAKE_REQUIRED_LINK_DIRECTORIES "${LIBMARIADB_LIBRARY_DIR}")
  endif(LIBMARIADB_LIBRARY)

  if(NOT LIBMARIADB_INCLUDE_DIR)
    message(WARNING "No mariadb include directory")
  endif(NOT LIBMARIADB_INCLUDE_DIR)

  if(NOT EXISTS "${LIBMARIADB_INCLUDE_DIR}/mysql.h")
    message(WARNING "No mysql.h in LIBMARIADB_INCLUDE_DIR (${LIBMARIADB_INCLUDE_DIR})")
  endif(NOT EXISTS "${LIBMARIADB_INCLUDE_DIR}/mysql.h")
endmacro()
