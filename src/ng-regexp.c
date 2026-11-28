/*
 * ng-regexp.c - the three hooks libregexp.c expects from its embedder.
 *
 * quickjs-ng links libregexp into libqjs without exporting it, so on ng the modules compile ng's libregexp.c and
 * libunicode.c themselves (see CMakeLists.txt) and supply what quickjs.c would: allocation through the context, no stack
 * check, no timeout. The opaque argument of lre_compile()/lre_exec() is the JSContext (utils.c, lexer.c, predicate.c).
 */
#include "quickjs-compat.h"

#ifdef QUICKJS_NG
#include <stdbool.h>

bool
lre_check_stack_overflow(void* opaque, size_t alloca_size) {
  (void)opaque;
  (void)alloca_size;
  return false;
}

int
lre_check_timeout(void* opaque) {
  (void)opaque;
  return 0;
}

/* the seed of libregexp's string hash: any fixed values will do */
const uint64_t*
lre_hash_key(void* opaque) {
  static const uint64_t key[4] = {0x2d358dccaa6c78a5ull, 0x8bb84b93962eacc9ull, 0x4b33a62ed433d4a3ull, 0x4d5a2da51de1aa47ull};

  (void)opaque;
  return key;
}

void*
lre_realloc(void* opaque, void* ptr, size_t size) {
  return js_realloc((JSContext*)opaque, ptr, size);
}
#endif
