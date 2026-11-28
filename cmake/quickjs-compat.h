/*
 * quickjs-compat.h - one source for the vanilla QuickJS fork and for quickjs-ng.
 *
 * include this instead of <quickjs.h>. Call sites are written in the vanilla form except where noted, and the macros
 * and static inline helpers below adapt them for quickjs-ng (QUICKJS_NG is defined when quickjs.h defines
 * QJS_VERSION_MAJOR, which only quickjs-ng does). On vanilla only the superset-form macros do anything.
 *
 *   write                              vanilla                     quickjs-ng
 *   JS_NewClassID(rt, &id)             drops rt                    as is (needs rt)
 *   JS_IsArray(ctx, v)                 as is                       drops ctx
 *   JS_IsError(ctx, v)                 as is                       drops ctx
 *   JS_IsBigInt(ctx, v)                as is (inline)              drops ctx
 *   JS_NewArrayBuffer(c,b,n,free,o,s)  as is                       boxes the free func in a realloc func
 *   JS_WriteObject2(c,&n,v,f,&t,&tl)   as is                       builds a JSSABTab
 *   JS_LoadModule(ctx, base, file)     as is                       adds attributes = undefined
 *   JS_SetInterruptHandler(rt,cb,o)    as is                       handler gets rt from its context
 *   JS_SetOpaque(obj, p)               as is                       result ignored (int on ng)
 *   BOOL, JS_BOOL, TRUE, FALSE         int                         int (ng uses bool, callbacks keep int)
 *   JS_CB_BOOL                         int                         bool: boolean parameter of a callback the engine calls
 *   JS_IsUncatchableError(ctx, v)      declare it yourself         drops ctx (ng declares it, do not redeclare)
 *
 * a function-like macro named like the function it wraps does not expand recursively, so the macros call the real
 * function. The helpers call the real function in parentheses, `(JS_NewArrayBuffer)(...)`, for the same reason.
 *
 * Not available on quickjs-ng, no shim possible: the debugger (quickjs-debugger.h), JS_SetStripInfo, JS_PrintValue*,
 * js_realloc2, JS_GetModuleStatus, JS_IsModuleAsync (JS_GetPropertyInternal and JS_SetPropertyInternal are
 * provided as helpers, see below). Guard code that
 * needs them with #ifndef QUICKJS_NG and give the ng build a real replacement.
 */
#ifndef QUICKJS_COMPAT_H
#define QUICKJS_COMPAT_H

#include <quickjs.h>

#ifdef QJS_VERSION_MAJOR
#define QUICKJS_NG 1
#endif

#ifdef QUICKJS_NG
#include <stdlib.h>

/* the vanilla boolean type; ng switched to <stdbool.h>, callbacks of both still return int where they did */
#ifndef JS_BOOL
#define JS_BOOL int
#endif
typedef int BOOL;

/* the type of the boolean parameters of callbacks the engine calls (JSHostPromiseRejectionTracker is_handled): bool on ng,
 * int on vanilla; a callback declared with BOOL is an incompatible pointer type on ng */
#define JS_CB_BOOL bool

/* quickjs-config.h of the fork defines the version string, ng has the numbers */
#ifndef CONFIG_VERSION
#define QJS_COMPAT_STR2(x) #x
#define QJS_COMPAT_STR(x) QJS_COMPAT_STR2(x)
#define CONFIG_VERSION QJS_COMPAT_STR(QJS_VERSION_MAJOR) "." QJS_COMPAT_STR(QJS_VERSION_MINOR) "." QJS_COMPAT_STR(QJS_VERSION_PATCH)
#endif
#ifndef countof
#define countof(x) (sizeof(x) / sizeof((x)[0]))
#endif
#ifndef TRUE
#define TRUE 1
#define FALSE 0
#endif

/* the fork's cutils.h helpers that ng's cutils.h dropped or renamed. ng's cutils.h is not installed with it: the
 * renamed ones exist only when a source or build tree provides it (C only: ng's cutils.h does not compile as C++, a C++ file includes <cutils.h> only #ifndef QUICKJS_NG; countof is
 * provided above) */
#if defined(__has_include) && !defined(__cplusplus)
#if __has_include(<cutils.h>)
#include <cutils.h>
#define has_suffix js__has_suffix
#define pstrcpy js__pstrcpy
#define pstrcat js__pstrcat
#define strstart js__strstart
#endif
#endif

/* same results as the fork's: UTF-8 of up to 6 bytes (the 5 and 6 byte forms are the ones JS strings never need, kept so
 * a round trip of any value matches), -1 for a malformed or truncated sequence, 0 when the value is too large */
static inline int
unicode_to_utf8(uint8_t* buf, unsigned int c) {
  uint8_t* q = buf;

  if(c < 0x80) {
    *q++ = c;
  } else {
    if(c < 0x800) {
      *q++ = (c >> 6) | 0xc0;
    } else {
      if(c < 0x10000) {
        *q++ = (c >> 12) | 0xe0;
      } else {
        if(c < 0x00200000) {
          *q++ = (c >> 18) | 0xf0;
        } else {
          if(c < 0x04000000) {
            *q++ = (c >> 24) | 0xf8;
          } else if(c < 0x80000000) {
            *q++ = (c >> 30) | 0xfc;
            *q++ = ((c >> 24) & 0x3f) | 0x80;
          } else {
            return 0;
          }
          *q++ = ((c >> 18) & 0x3f) | 0x80;
        }
        *q++ = ((c >> 12) & 0x3f) | 0x80;
      }
      *q++ = ((c >> 6) & 0x3f) | 0x80;
    }
    *q++ = (c & 0x3f) | 0x80;
  }

  return q - buf;
}

static inline int
unicode_from_utf8(const uint8_t* p, int max_len, const uint8_t** pp) {
  static const unsigned char first_mask[5] = {0x1f, 0x0f, 0x07, 0x03, 0x01};
  static const unsigned int min_code[5] = {0x80, 0x800, 0x10000, 0x00200000, 0x04000000};
  int l, c, b, i;

  c = *p++;

  if(c < 0x80) {
    *pp = p;
    return c;
  }

  if(c >= 0xc0 && c <= 0xdf)
    l = 1;
  else if(c >= 0xe0 && c <= 0xef)
    l = 2;
  else if(c >= 0xf0 && c <= 0xf7)
    l = 3;
  else if(c >= 0xf8 && c <= 0xfb)
    l = 4;
  else if(c == 0xfc || c == 0xfd)
    l = 5;
  else
    return -1;

  if(l > max_len - 1)
    return -1;

  c &= first_mask[l - 1];

  for(i = 0; i < l; i++) {
    b = *p++;

    if(b < 0x80 || b >= 0xc0)
      return -1;

    c = (c << 6) | (b & 0x3f);
  }

  if(c < (int)min_code[l - 1])
    return -1;

  *pp = p;
  return c;
}

/* the two internals the fork exports. With the receiver the object itself (every qjs-modules call) this is the plain
 * call; another receiver (a getter that must see `this_val` instead of the prototype it was found on) goes through
 * Reflect.get. throw_ref_error only matters for global lookups and is ignored. The set variant ignores the receiver and
 * the flags: JS_SetProperty of ng always throws on failure (a no-throw JS_SetPropertyInternal call throws on ng) */
static inline JSValue
js_compat_get_property_internal(JSContext* ctx, JSValueConst obj, JSAtom prop, JSValueConst receiver, int throw_ref_error) {
  JSValue reflect, get, key, args[3], ret;
  JSValue global;

  (void)throw_ref_error;

  if(JS_VALUE_GET_TAG(obj) == JS_VALUE_GET_TAG(receiver) && JS_VALUE_GET_PTR(obj) == JS_VALUE_GET_PTR(receiver))
    return JS_GetProperty(ctx, obj, prop);

  global = JS_GetGlobalObject(ctx);
  reflect = JS_GetPropertyStr(ctx, global, "Reflect");
  JS_FreeValue(ctx, global);
  get = JS_GetPropertyStr(ctx, reflect, "get");
  key = JS_AtomToValue(ctx, prop);
  args[0] = obj;
  args[1] = key;
  args[2] = receiver;
  ret = JS_Call(ctx, get, reflect, 3, args);
  JS_FreeValue(ctx, key);
  JS_FreeValue(ctx, get);
  JS_FreeValue(ctx, reflect);
  return ret;
}

static inline int
js_compat_set_property_internal(JSContext* ctx, JSValueConst obj, JSAtom prop, JSValue val, JSValueConst receiver, int flags) {
  (void)receiver;
  (void)flags;
  return JS_SetProperty(ctx, obj, prop, val);
}

#define JS_GetPropertyInternal(ctx, obj, prop, receiver, throw_ref_error) \
  js_compat_get_property_internal(ctx, obj, prop, receiver, throw_ref_error)
#define JS_SetPropertyInternal(ctx, obj, prop, val, receiver, flags) \
  js_compat_set_property_internal(ctx, obj, prop, val, receiver, flags)

/* the clamping index conversion of the fork (slice/at style arguments): saturate the number to int64, add neg_offset to a
 * negative result, clamp to [min, max]. NaN is 0. Not in ng's quickjs.h; do not redeclare it */
static inline int
JS_ToInt64Clamp(JSContext* ctx, int64_t* pres, JSValueConst val, int64_t min, int64_t max, int64_t neg_offset) {
  double d;

  if(JS_ToFloat64(ctx, &d, val))
    return -1;

  if(d != d)
    *pres = 0;
  else if(d >= 9223372036854775807.0)
    *pres = INT64_MAX;
  else if(d <= -9223372036854775808.0)
    *pres = INT64_MIN;
  else
    *pres = (int64_t)d;

  if(*pres < 0)
    *pres += neg_offset;
  if(*pres < min)
    *pres = min;
  else if(*pres > max)
    *pres = max;

  return 0;
}

/* ng names the vanilla argument-less ones differently, or has dropped the context */
#define JS_IsArray(ctx, val) JS_IsArray(val)
#define JS_IsError(ctx, val) JS_IsError(val)
#define JS_IsBigInt(ctx, val) JS_IsBigInt(val)
#define JS_IsUncatchableError(ctx, val) JS_IsUncatchableError(val)

typedef void JSFreeArrayBufferDataFunc(JSRuntime* rt, void* opaque, void* ptr);

/* ng manages external ArrayBuffer memory with one realloc function (size 0 = free); the vanilla free function and its
 * opaque travel in a box that the realloc function owns until the final size 0 call. Such a buffer cannot grow:
 * a resize or transfer to a larger size fails (NULL), shrinking keeps the block */
typedef struct {
  JSFreeArrayBufferDataFunc* free_func;
  void* opaque;
  size_t len;
} JSCompatArrayBufferBox;

static inline void*
js_compat_arraybuffer_realloc(JSRuntime* rt, void* opaque, void* ptr, size_t size) {
  JSCompatArrayBufferBox* box = (JSCompatArrayBufferBox*)opaque;

  if(size == 0) {
    if(box->free_func)
      box->free_func(rt, box->opaque, ptr);
    js_free_rt(rt, box);
    return NULL;
  }

  if(size > box->len)
    return NULL;

  box->len = size;
  return ptr;
}

static inline JSValue
js_compat_new_arraybuffer(
    JSContext* ctx, uint8_t* buf, size_t len, JSFreeArrayBufferDataFunc* free_func, void* opaque, int is_shared) {
  JSCompatArrayBufferBox* box;
  JSValue ret;

  if(!(box = (JSCompatArrayBufferBox*)js_malloc(ctx, sizeof(*box))))
    return JS_EXCEPTION;

  box->free_func = free_func;
  box->opaque = opaque;
  box->len = len;

  ret = (JS_NewArrayBuffer)(ctx, buf, len, 0, js_compat_arraybuffer_realloc, box, is_shared != 0);

  /* on failure the engine has not taken the memory over */
  if(JS_IsException(ret))
    js_free(ctx, box);

  return ret;
}

#define JS_NewArrayBuffer(ctx, buf, len, free_func, opaque, is_shared) \
  js_compat_new_arraybuffer(ctx, buf, len, free_func, opaque, is_shared)

/* vanilla returns the shared array buffer table as two out values, ng as a struct */
static inline uint8_t*
js_compat_write_object2(JSContext* ctx, size_t* psize, JSValueConst obj, int flags, uint8_t*** psab_tab,
                        size_t* psab_tab_len) {
  JSSABTab sab = {0, 0};
  uint8_t* ret = (JS_WriteObject2)(ctx, psize, obj, flags, psab_tab || psab_tab_len ? &sab : NULL);

  if(psab_tab)
    *psab_tab = sab.tab;
  if(psab_tab_len)
    *psab_tab_len = sab.len;

  return ret;
}

#define JS_WriteObject2(ctx, psize, obj, flags, psab_tab, psab_tab_len) \
  js_compat_write_object2(ctx, psize, obj, flags, psab_tab, psab_tab_len)

/* the attributes (import attributes object) of ng's loader; undefined is what a plain load means */
#define JS_LoadModule(ctx, basename, filename) (JS_LoadModule)(ctx, basename, filename, JS_UNDEFINED)

/* the handler of ng is called with the context. The box that carries the vanilla handler and its opaque stays
 * allocated until the runtime goes (one per call: set the handler once per runtime) */
typedef struct {
  int (*handler)(JSRuntime*, void*);
  void* opaque;
} JSCompatInterruptBox;

static inline int
js_compat_interrupt_handler(JSContext* ctx, void* opaque) {
  JSCompatInterruptBox* box = (JSCompatInterruptBox*)opaque;

  return box->handler(JS_GetRuntime(ctx), box->opaque);
}

static inline void
js_compat_set_interrupt_handler(JSRuntime* rt, int (*handler)(JSRuntime*, void*), void* opaque) {
  JSCompatInterruptBox* box;

  if(!handler) {
    (JS_SetInterruptHandler)(rt, NULL, NULL);
    return;
  }

  if(!(box = (JSCompatInterruptBox*)js_malloc_rt(rt, sizeof(*box))))
    return;

  box->handler = handler;
  box->opaque = opaque;
  (JS_SetInterruptHandler)(rt, js_compat_interrupt_handler, box);
}

#define JS_SetInterruptHandler(rt, handler, opaque) js_compat_set_interrupt_handler(rt, handler, opaque)

#else /* vanilla */

#define JS_CB_BOOL int

/* BOOL, TRUE and FALSE come with it */
#include <cutils.h>

/* the runtime is only needed by ng (its class id counter lives in the runtime) */
#define JS_NewClassID(rt, pclass_id) JS_NewClassID(pclass_id)

#endif /* QUICKJS_NG */

#endif /* QUICKJS_COMPAT_H */
