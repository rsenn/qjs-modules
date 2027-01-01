/*
 * quickjs-deflate.c - native zlib deflate/inflate module for quickjs
 *
 * provides raw inflate (inflateInit2 with windowBits = -15) and crc32.
 *
 * this module links against system zlib.
 */

#include <zlib.h>
#include "buffer-utils.h"
#include <cutils.h>
#include <quickjs-compat.h>
#include "utils.h"

static inline BOOL
deflate_is_buffer(JSContext* ctx, JSValueConst value) {
  return js_is_arraybuffer(ctx, value) || js_is_sharedarraybuffer(ctx, value) ||
         js_is_typedarray(ctx, value) || js_is_dataview(ctx, value);
}

static JSValue
deflate_throw(JSContext* ctx, BOOL range, const char* code, const char* msg) {
  JSValue err;

  if (range)
    JS_ThrowRangeError(ctx, "%s", msg);
  else
    JS_ThrowTypeError(ctx, "%s", msg);

  err = JS_GetException(ctx);
  JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, code));
  return JS_Throw(ctx, err);
}

static JSValue
js_inflate_raw_sync(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  if (argc == 0)
    return deflate_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "argument 1 must be an ArrayBuffer or typed array");

  if (!deflate_is_buffer(ctx, argv[0]))
    return deflate_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "argument 1 must be an ArrayBuffer or typed array");

  InputBuffer input = js_input_buffer(ctx, argv[0]);
  if (JS_IsException(input.value)) {
    inputbuffer_free(&input, ctx);
    return JS_EXCEPTION;
  }
  if (!input.size) {
    inputbuffer_free(&input, ctx);
    return deflate_throw(ctx, FALSE, "Z_BUF_ERROR", "unexpected end of file");
  }

  uint32_t max_output_length = 0;
  if (argc > 1 && !JS_IsUndefined(argv[1])) {
    JSValue opts = argv[1];
    if (!JS_IsObject(opts)) {
      inputbuffer_free(&input, ctx);
      return deflate_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "argument 2 must be an object");
    }
    JSValue max_len_val = JS_GetPropertyStr(ctx, opts, "maxOutputLength");
    if (!JS_IsUndefined(max_len_val)) {
      if (JS_ToUint32(ctx, &max_output_length, max_len_val)) {
        JS_FreeValue(ctx, max_len_val);
        inputbuffer_free(&input, ctx);
        return JS_EXCEPTION;
      }
    }
    JS_FreeValue(ctx, max_len_val);
  }

  z_stream strm = {0};
  strm.next_in = (Bytef*)inputbuffer_begin(&input);
  strm.avail_in = (uInt)inputbuffer_length(&input);

  int ret = inflateInit2(&strm, -15);
  if (ret != Z_OK) {
    inputbuffer_free(&input, ctx);
    return deflate_throw(ctx, FALSE, "Z_DATA_ERROR", strm.msg ? strm.msg : "inflateInit2 failed");
  }

  DynBuf output;
  dbuf_init_ctx(ctx, &output);

  size_t initial_output_size = strm.avail_in * 2 + 256;
  if (max_output_length) {
    if (initial_output_size > max_output_length + 1)
      initial_output_size = max_output_length + 1;
  }
  if (initial_output_size < 256 && (!max_output_length || 256 <= max_output_length + 1))
    initial_output_size = 256;

  if (dbuf_claim(&output, initial_output_size)) {
    inflateEnd(&strm);
    inputbuffer_free(&input, ctx);
    return JS_ThrowOutOfMemory(ctx);
  }

  strm.next_out = output.buf;
  strm.avail_out = (uInt)initial_output_size;
  output.size = initial_output_size;

  while (1) {
    if (strm.avail_out == 0) {
      size_t current_size = output.size;
      if (max_output_length && current_size >= max_output_length) {
        inflateEnd(&strm);
        inputbuffer_free(&input, ctx);
        dbuf_free(&output);
        return deflate_throw(ctx, TRUE, "ERR_BUFFER_TOO_LARGE", "output exceeds maxOutputLength");
      }
      size_t new_size = current_size * 2;
      if (max_output_length && new_size > max_output_length + 1)
        new_size = max_output_length + 1;
      if (dbuf_claim(&output, new_size)) {
        inflateEnd(&strm);
        inputbuffer_free(&input, ctx);
        dbuf_free(&output);
        return JS_ThrowOutOfMemory(ctx);
      }
      strm.next_out = output.buf + current_size;
      strm.avail_out = (uInt)(new_size - current_size);
      output.size = new_size;
    }

    ret = inflate(&strm, Z_NO_FLUSH);
    if (ret == Z_STREAM_END)
      break;

    if (ret == Z_DATA_ERROR) {
      inflateEnd(&strm);
      inputbuffer_free(&input, ctx);
      dbuf_free(&output);
      return deflate_throw(ctx, FALSE, "Z_DATA_ERROR", strm.msg ? strm.msg : "corrupt or truncated deflate data");
    }
    if (ret == Z_BUF_ERROR) {
      inflateEnd(&strm);
      inputbuffer_free(&input, ctx);
      dbuf_free(&output);
      return deflate_throw(ctx, FALSE, "Z_BUF_ERROR", "unexpected end of file");
    }
    if (ret != Z_OK) {
      inflateEnd(&strm);
      inputbuffer_free(&input, ctx);
      dbuf_free(&output);
      return deflate_throw(ctx, FALSE, "Z_DATA_ERROR", "inflate failed");
    }
  }

  inflateEnd(&strm);
  inputbuffer_free(&input, ctx);

  output.size = output.size - strm.avail_out;
  if (max_output_length && output.size > max_output_length) {
    dbuf_free(&output);
    return deflate_throw(ctx, TRUE, "ERR_BUFFER_TOO_LARGE", "output exceeds maxOutputLength");
  }
  return dbuf_toarraybuffer(&output, ctx);
}

static JSValue
js_crc32(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  if (argc == 0)
    return deflate_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "argument 1 must be an ArrayBuffer or typed array");

  if (!deflate_is_buffer(ctx, argv[0]))
    return deflate_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "argument 1 must be an ArrayBuffer or typed array");

  InputBuffer input = js_input_buffer(ctx, argv[0]);
  if (JS_IsException(input.value)) {
    inputbuffer_free(&input, ctx);
    return JS_EXCEPTION;
  }
  uint32_t crc = 0;
  if (argc > 1 && !JS_IsUndefined(argv[1])) {
    uint32_t val;
    if (JS_ToUint32(ctx, &val, argv[1]))
      val = 0;
    crc = val;
  }
  crc = crc32(crc, (const Bytef*)inputbuffer_begin(&input), (uInt)inputbuffer_length(&input));
  inputbuffer_free(&input, ctx);
  return JS_NewUint32(ctx, crc);
}

static const JSCFunctionListEntry js_deflate_functions[] = {
    JS_CFUNC_DEF("inflateRawSync", 1, js_inflate_raw_sync),
    JS_CFUNC_DEF("crc32", 1, js_crc32),
};

static int
js_deflate_init(JSContext* ctx, JSModuleDef* m) {
  if (m)
    JS_SetModuleExportList(ctx, m, js_deflate_functions, countof(js_deflate_functions));
  return 0;
}

#ifdef JS_SHARED_LIBRARY
#define JS_INIT_MODULE js_init_module
#else
#define JS_INIT_MODULE js_init_module_deflate
#endif

VISIBLE JSModuleDef*
JS_INIT_MODULE(JSContext* ctx, const char* module_name) {
  JSModuleDef* m;
  if ((m = JS_NewCModule(ctx, module_name, js_deflate_init)))
    JS_AddModuleExportList(ctx, m, js_deflate_functions, countof(js_deflate_functions));
  return m;
}