#include "char-utils.h"
#include "buffer-utils.h"
#include "stream-utils.h"
#include "defines.h"
#include "utils.h"
#include "debug.h"

#include "tutf8e/include/tutf8e.h"

#include <sys/types.h>
#include <libutf.h>

/**
 * \addtogroup quickjs-textdecoder
 * @{
 */

static thread_local JSClassID js_decoder_class_id, js_encoder_class_id;
static thread_local JSValue textdecoder_proto, textdecoder_ctor, textencoder_proto, textencoder_ctor;

typedef enum utf_encoding {
  UNKNOWN = 0,
  UTF8 /* = 1 */,
  UTF16 /* = 2 */,
  UTF32 /* = 3 */,
} UTFCharset;

typedef enum text_encoding {
  UTF16LE = 2,
  UTF32LE = 3,
  UTF16BE = 6,
  UTF32BE = 7,
  ISO_8859_1,
  ISO_8859_2,
  ISO_8859_3,
  ISO_8859_4,
  ISO_8859_5,
  ISO_8859_6,
  ISO_8859_7,
  ISO_8859_8,
  ISO_8859_9,
  ISO_8859_10,
  ISO_8859_11,
  ISO_8859_13,
  ISO_8859_14,
  ISO_8859_15,
  ISO_8859_16,
  WINDOWS_1250,
  WINDOWS_1251,
  WINDOWS_1252,
  WINDOWS_1253,
  WINDOWS_1254,
  WINDOWS_1255,
  WINDOWS_1256,
  WINDOWS_1257,
  WINDOWS_1258,
  WINDOWS_874,  /* iso-8859-11 table with 9 bytes in 0x80..0x97 changed */
  ISO_8859_8_I, /* iso-8859-8 table under its own name */
} TextEncoding;

#define TextcodeType \
  PACK union { \
    struct { \
      UTFCharset char_set : 2; \
      Endian endian : 1; \
    }; \
    TextEncoding type_code; \
  }; \
  ENDPACK

struct text_coder {
  uint8_t buf[UTF8_CHAR_LEN_MAX];
  uint8_t buflen;
  TextcodeType uint32_t cp;  /* utf-8: code point so far, utf-16: lead surrogate */
  uint8_t needed, seen;      /* utf-8: continuation bytes expected and read */
  uint8_t lower, upper;      /* utf-8: allowed range of the next byte */
  unsigned fatal : 1;        /* decode errors throw instead of giving U+FFFD */
  unsigned ignore_bom : 1;   /* keep a leading U+FEFF */
  unsigned bom_seen : 1;     /* the first code point of the stream is out */
  unsigned do_not_flush : 1; /* the last decode() had stream: true */
};

typedef struct text_coder TextEncoder;
typedef struct text_coder TextDecoder;

static const TUTF8encoder* tutf8e_coders[] = {
    /* 0, 0, 0, 0, 0, 0, 0, 0, */
    &tutf8e_encoder_iso_8859_1,   &tutf8e_encoder_iso_8859_2,   &tutf8e_encoder_iso_8859_3,   &tutf8e_encoder_iso_8859_4,   &tutf8e_encoder_iso_8859_5,
    &tutf8e_encoder_iso_8859_6,   &tutf8e_encoder_iso_8859_7,   &tutf8e_encoder_iso_8859_8,   &tutf8e_encoder_iso_8859_9,   &tutf8e_encoder_iso_8859_10,
    &tutf8e_encoder_iso_8859_11,  &tutf8e_encoder_iso_8859_13,  &tutf8e_encoder_iso_8859_14,  &tutf8e_encoder_iso_8859_15,  &tutf8e_encoder_iso_8859_16,
    &tutf8e_encoder_windows_1250, &tutf8e_encoder_windows_1251, &tutf8e_encoder_windows_1252, &tutf8e_encoder_windows_1253, &tutf8e_encoder_windows_1254,
    &tutf8e_encoder_windows_1255, &tutf8e_encoder_windows_1256, &tutf8e_encoder_windows_1257, &tutf8e_encoder_windows_1258,
};

static const char* const textcode_encodings[] = {
    "unknown",      "utf-8",        "utf-16le",     "utf-32le",     "unknown",      "utf-8",        "utf-16be",     "utf-32be",     "iso-8859-1",
    "iso-8859-2",   "iso-8859-3",   "iso-8859-4",   "iso-8859-5",   "iso-8859-6",   "iso-8859-7",   "iso-8859-8",   "iso-8859-9",   "iso-8859-10",
    "iso-8859-11",  "iso-8859-13",  "iso-8859-14",  "iso-8859-15",  "iso-8859-16",  "windows-1250", "windows-1251", "windows-1252", "windows-1253",
    "windows-1254", "windows-1255", "windows-1256", "windows-1257", "windows-1258", "windows-874",  "iso-8859-8-i",
};

/* WHATWG encoding labels, sorted for bsearch(), plus utf-32 as an extension.
 * generated from https://encoding.spec.whatwg.org/encodings.json */
static const struct textcode_label {
  const char* label;
  uint8_t code;
} textcode_labels[] = {
    {"ansi_x3.4-1968", WINDOWS_1252},
    {"arabic", ISO_8859_6},
    {"ascii", WINDOWS_1252},
    {"asmo-708", ISO_8859_6},
    {"cp1250", WINDOWS_1250},
    {"cp1251", WINDOWS_1251},
    {"cp1252", WINDOWS_1252},
    {"cp1253", WINDOWS_1253},
    {"cp1254", WINDOWS_1254},
    {"cp1255", WINDOWS_1255},
    {"cp1256", WINDOWS_1256},
    {"cp1257", WINDOWS_1257},
    {"cp1258", WINDOWS_1258},
    {"cp819", WINDOWS_1252},
    {"csiso88596e", ISO_8859_6},
    {"csiso88596i", ISO_8859_6},
    {"csiso88598e", ISO_8859_8},
    {"csiso88598i", ISO_8859_8_I},
    {"csisolatin1", WINDOWS_1252},
    {"csisolatin2", ISO_8859_2},
    {"csisolatin3", ISO_8859_3},
    {"csisolatin4", ISO_8859_4},
    {"csisolatin5", WINDOWS_1254},
    {"csisolatin6", ISO_8859_10},
    {"csisolatin9", ISO_8859_15},
    {"csisolatinarabic", ISO_8859_6},
    {"csisolatincyrillic", ISO_8859_5},
    {"csisolatingreek", ISO_8859_7},
    {"csisolatinhebrew", ISO_8859_8},
    {"csunicode", UTF16LE},
    {"cyrillic", ISO_8859_5},
    {"dos-874", WINDOWS_874},
    {"ecma-114", ISO_8859_6},
    {"ecma-118", ISO_8859_7},
    {"elot_928", ISO_8859_7},
    {"greek", ISO_8859_7},
    {"greek8", ISO_8859_7},
    {"hebrew", ISO_8859_8},
    {"ibm819", WINDOWS_1252},
    {"iso-10646-ucs-2", UTF16LE},
    {"iso-8859-1", WINDOWS_1252},
    {"iso-8859-10", ISO_8859_10},
    {"iso-8859-11", WINDOWS_874},
    {"iso-8859-13", ISO_8859_13},
    {"iso-8859-14", ISO_8859_14},
    {"iso-8859-15", ISO_8859_15},
    {"iso-8859-16", ISO_8859_16},
    {"iso-8859-2", ISO_8859_2},
    {"iso-8859-3", ISO_8859_3},
    {"iso-8859-4", ISO_8859_4},
    {"iso-8859-5", ISO_8859_5},
    {"iso-8859-6", ISO_8859_6},
    {"iso-8859-6-e", ISO_8859_6},
    {"iso-8859-6-i", ISO_8859_6},
    {"iso-8859-7", ISO_8859_7},
    {"iso-8859-8", ISO_8859_8},
    {"iso-8859-8-e", ISO_8859_8},
    {"iso-8859-8-i", ISO_8859_8_I},
    {"iso-8859-9", WINDOWS_1254},
    {"iso-ir-100", WINDOWS_1252},
    {"iso-ir-101", ISO_8859_2},
    {"iso-ir-109", ISO_8859_3},
    {"iso-ir-110", ISO_8859_4},
    {"iso-ir-126", ISO_8859_7},
    {"iso-ir-127", ISO_8859_6},
    {"iso-ir-138", ISO_8859_8},
    {"iso-ir-144", ISO_8859_5},
    {"iso-ir-148", WINDOWS_1254},
    {"iso-ir-157", ISO_8859_10},
    {"iso8859-1", WINDOWS_1252},
    {"iso8859-10", ISO_8859_10},
    {"iso8859-11", WINDOWS_874},
    {"iso8859-13", ISO_8859_13},
    {"iso8859-14", ISO_8859_14},
    {"iso8859-15", ISO_8859_15},
    {"iso8859-2", ISO_8859_2},
    {"iso8859-3", ISO_8859_3},
    {"iso8859-4", ISO_8859_4},
    {"iso8859-5", ISO_8859_5},
    {"iso8859-6", ISO_8859_6},
    {"iso8859-7", ISO_8859_7},
    {"iso8859-8", ISO_8859_8},
    {"iso8859-9", WINDOWS_1254},
    {"iso88591", WINDOWS_1252},
    {"iso885910", ISO_8859_10},
    {"iso885911", WINDOWS_874},
    {"iso885913", ISO_8859_13},
    {"iso885914", ISO_8859_14},
    {"iso885915", ISO_8859_15},
    {"iso88592", ISO_8859_2},
    {"iso88593", ISO_8859_3},
    {"iso88594", ISO_8859_4},
    {"iso88595", ISO_8859_5},
    {"iso88596", ISO_8859_6},
    {"iso88597", ISO_8859_7},
    {"iso88598", ISO_8859_8},
    {"iso88599", WINDOWS_1254},
    {"iso_8859-1", WINDOWS_1252},
    {"iso_8859-15", ISO_8859_15},
    {"iso_8859-1:1987", WINDOWS_1252},
    {"iso_8859-2", ISO_8859_2},
    {"iso_8859-2:1987", ISO_8859_2},
    {"iso_8859-3", ISO_8859_3},
    {"iso_8859-3:1988", ISO_8859_3},
    {"iso_8859-4", ISO_8859_4},
    {"iso_8859-4:1988", ISO_8859_4},
    {"iso_8859-5", ISO_8859_5},
    {"iso_8859-5:1988", ISO_8859_5},
    {"iso_8859-6", ISO_8859_6},
    {"iso_8859-6:1987", ISO_8859_6},
    {"iso_8859-7", ISO_8859_7},
    {"iso_8859-7:1987", ISO_8859_7},
    {"iso_8859-8", ISO_8859_8},
    {"iso_8859-8:1988", ISO_8859_8},
    {"iso_8859-9", WINDOWS_1254},
    {"iso_8859-9:1989", WINDOWS_1254},
    {"l1", WINDOWS_1252},
    {"l2", ISO_8859_2},
    {"l3", ISO_8859_3},
    {"l4", ISO_8859_4},
    {"l5", WINDOWS_1254},
    {"l6", ISO_8859_10},
    {"l9", ISO_8859_15},
    {"latin1", WINDOWS_1252},
    {"latin2", ISO_8859_2},
    {"latin3", ISO_8859_3},
    {"latin4", ISO_8859_4},
    {"latin5", WINDOWS_1254},
    {"latin6", ISO_8859_10},
    {"logical", ISO_8859_8_I},
    {"sun_eu_greek", ISO_8859_7},
    {"tis-620", WINDOWS_874},
    {"ucs-2", UTF16LE},
    {"unicode", UTF16LE},
    {"unicode-1-1-utf-8", UTF8},
    {"unicode11utf8", UTF8},
    {"unicode20utf8", UTF8},
    {"unicodefeff", UTF16LE},
    {"unicodefffe", UTF16BE},
    {"us-ascii", WINDOWS_1252},
    {"utf-16", UTF16LE},
    {"utf-16be", UTF16BE},
    {"utf-16le", UTF16LE},
    {"utf-32", UTF32LE},
    {"utf-32be", UTF32BE},
    {"utf-32le", UTF32LE},
    {"utf-8", UTF8},
    {"utf8", UTF8},
    {"visual", ISO_8859_8},
    {"windows-1250", WINDOWS_1250},
    {"windows-1251", WINDOWS_1251},
    {"windows-1252", WINDOWS_1252},
    {"windows-1253", WINDOWS_1253},
    {"windows-1254", WINDOWS_1254},
    {"windows-1255", WINDOWS_1255},
    {"windows-1256", WINDOWS_1256},
    {"windows-1257", WINDOWS_1257},
    {"windows-1258", WINDOWS_1258},
    {"windows-874", WINDOWS_874},
    {"x-cp1250", WINDOWS_1250},
    {"x-cp1251", WINDOWS_1251},
    {"x-cp1252", WINDOWS_1252},
    {"x-cp1253", WINDOWS_1253},
    {"x-cp1254", WINDOWS_1254},
    {"x-cp1255", WINDOWS_1255},
    {"x-cp1256", WINDOWS_1256},
    {"x-cp1257", WINDOWS_1257},
    {"x-cp1258", WINDOWS_1258},
    {"x-unicode20utf8", UTF8},
};

/* windows-874 bytes 0x80..0x97, the rest is the iso-8859-11 table */
static const uint16_t textdecoder_windows_874[] = {
    0x20ac, 0x0081, 0x0082, 0x0083, 0x0084, 0x2026, 0x0086, 0x0087, 0x0088, 0x0089, 0x008a, 0x008b,
    0x008c, 0x008d, 0x008e, 0x008f, 0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
};

enum {
  DECODER_DECODE,
  DECODER_END,
};
enum {
  DECODER_ENCODING,
  DECODER_ENDIANNESS,
  DECODER_BUFFERED,
  DECODER_FATAL,
  DECODER_IGNOREBOM,
};

/* throws a TypeError, or a RangeError if range, with Node's code property.
 * returns JS_EXCEPTION with an exception pending. */
static JSValue
textcode_throw(JSContext* ctx, BOOL range, const char* code, const char* msg) {
  JSValue err;

  if(range)
    JS_ThrowRangeError(ctx, "%s", msg);
  else
    JS_ThrowTypeError(ctx, "%s", msg);

  err = JS_GetException(ctx);
  JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, code));
  return JS_Throw(ctx, err);
}

static int
textcode_label_cmp(const void* key, const void* entry) {
  return strcmp(key, ((const struct textcode_label*)entry)->label);
}

static inline BOOL
textcode_is_space(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\f' || c == '\r';
}

/* the encoding a WHATWG label names, case and surrounding space ignored.
 *
 *   " Latin1 "  gives WINDOWS_1252
 *
 * never throws: returns the TextEncoding, or -1 for an unknown label. */
static int
textcode_lookup(const char* s, size_t len) {
  const struct textcode_label* found;
  char name[32];

  while(len && textcode_is_space(*s))
    s++, len--;

  while(len && textcode_is_space(s[len - 1]))
    len--;

  if(len >= sizeof(name) || memchr(s, '\0', len))
    return -1;

  for(size_t i = 0; i < len; i++)
    name[i] = s[i] >= 'A' && s[i] <= 'Z' ? s[i] + 32 : s[i];

  name[len] = '\0';
  found = bsearch(name, textcode_labels, countof(textcode_labels), sizeof(textcode_labels[0]), textcode_label_cmp);

  return found ? found->code : -1;
}

/* the decoder state of a fresh stream */
static void
textdecoder_reset(TextDecoder* dec) {
  dec->buflen = dec->needed = dec->seen = 0;
  dec->cp = 0;
  dec->lower = 0x80;
  dec->upper = 0xbf;
  dec->bom_seen = 0;
}

static inline void
textdecoder_put(DynBuf* db, uint32_t cp) {
  uint8_t* p;

  if(cp < 0x80)
    dbuf_putc(db, cp);
  else if((p = dbuf_reserve(db, UTF8_CHAR_LEN_MAX)))
    db->size += unicode_to_utf8(p, cp);
}

/* one decode error: U+FFFD, or a TypeError when the decoder is fatal.
 * returns 0, or -1 with an exception pending. */
static int
textdecoder_error(TextDecoder* dec, DynBuf* db, JSContext* ctx) {
  char msg[64];

  if(!dec->fatal) {
    dbuf_put(db, (const uint8_t*)"\xef\xbf\xbd", 3);
    return 0;
  }

  snprintf(msg, sizeof(msg), "The encoded data was not valid for encoding %s", textcode_encodings[dec->type_code]);
  textcode_throw(ctx, FALSE, "ERR_ENCODING_INVALID_ENCODED_DATA", msg);
  return -1;
}

/**
 * WHATWG utf-8 decode: one U+FFFD per maximal invalid subpart.
 *
 * valid input is not copied: the run of valid bytes after the last error
 * stays in p for the caller, as [*pstart, *pend).
 *
 *   TextDecoder*    dec     decoder state, kept across calls
 *   const uint8_t*  p       input bytes
 *   size_t          n       input length
 *   BOOL            flush   end of stream, an open sequence is an error
 *   DynBuf*         db      output before the valid run
 *   size_t*         pstart  start of the valid run
 *   size_t*         pend    end of the valid run
 *
 *   returns 0, or -1 with an exception pending (fatal).
 */
static int
textdecoder_utf8(TextDecoder* dec, const uint8_t* p, size_t n, BOOL flush, DynBuf* db, size_t* pstart, size_t* pend, JSContext* ctx) {
  size_t i = 0, start = 0;
  ssize_t seq = -1; /* where the open sequence starts, -1 if before p */

  while(i < n) {
    uint8_t b = p[i];

    if(!dec->needed) {
      if(b < 0x80) {
        uint64_t word;

        /* skip ASCII 8 bytes at a time */
        for(i++; i + 8 <= n; i += 8) {
          memcpy(&word, p + i, 8);

          if(word & 0x8080808080808080ULL)
            break;
        }

        continue;
      }

      if(b >= 0xc2 && b <= 0xdf) {
        dec->needed = 1;
        dec->cp = b & 0x1f;
      } else if(b >= 0xe0 && b <= 0xef) {
        dec->lower = b == 0xe0 ? 0xa0 : 0x80;
        dec->upper = b == 0xed ? 0x9f : 0xbf;
        dec->needed = 2;
        dec->cp = b & 0xf;
      } else if(b >= 0xf0 && b <= 0xf4) {
        dec->lower = b == 0xf0 ? 0x90 : 0x80;
        dec->upper = b == 0xf4 ? 0x8f : 0xbf;
        dec->needed = 3;
        dec->cp = b & 0x7;
      } else {
        dbuf_put(db, p + start, i - start);

        if(textdecoder_error(dec, db, ctx))
          return -1;

        start = ++i;
        continue;
      }

      seq = i++;
      continue;
    }

    if(b < dec->lower || b > dec->upper) {
      /* the open sequence is one error, b is read again */
      if(seq >= 0)
        dbuf_put(db, p + start, seq - start);

      dec->needed = dec->seen = 0;
      dec->lower = 0x80;
      dec->upper = 0xbf;

      if(textdecoder_error(dec, db, ctx))
        return -1;

      start = i;
      seq = -1;
      continue;
    }

    dec->lower = 0x80;
    dec->upper = 0xbf;
    dec->cp = (dec->cp << 6) | (b & 0x3f);
    i++;

    if(++dec->seen == dec->needed) {
      if(seq < 0) {
        textdecoder_put(db, dec->cp);
        start = i;
      }

      dec->needed = dec->seen = 0;
      seq = -1;
    }
  }

  *pstart = start;
  *pend = n;
  dec->buflen = dec->needed ? dec->seen + 1 : 0;

  if(dec->needed) {
    *pend = seq >= 0 ? (size_t)seq : start;

    if(flush) {
      dbuf_put(db, p + start, *pend - start);
      *pstart = *pend = n;
      textdecoder_reset(dec);
      return textdecoder_error(dec, db, ctx);
    }
  }

  return 0;
}

/* WHATWG utf-16le/be decode, a lone surrogate or odd byte is U+FFFD.
 * returns 0, or -1 with an exception pending (fatal). */
static int
textdecoder_utf16(TextDecoder* dec, const uint8_t* p, size_t n, BOOL flush, DynBuf* db, JSContext* ctx) {
  for(size_t i = 0; i < n; i++) {
    uint32_t u;

    if(!dec->buflen) {
      dec->buf[0] = p[i];
      dec->buflen = 1;
      continue;
    }

    u = dec->endian == BIG ? (dec->buf[0] << 8) | p[i] : (p[i] << 8) | dec->buf[0];
    dec->buflen = 0;

    if(dec->cp) {
      uint32_t lead = dec->cp;

      dec->cp = 0;

      if(u >= 0xdc00 && u <= 0xdfff) {
        textdecoder_put(db, 0x10000 + ((lead - 0xd800) << 10) + (u - 0xdc00));
        continue;
      }

      if(textdecoder_error(dec, db, ctx))
        return -1;
    }

    if(u >= 0xd800 && u <= 0xdbff)
      dec->cp = u;
    else if(u >= 0xdc00 && u <= 0xdfff) {
      if(textdecoder_error(dec, db, ctx))
        return -1;
    } else
      textdecoder_put(db, u);
  }

  if(flush && (dec->cp || dec->buflen)) {
    dec->cp = dec->buflen = 0;
    return textdecoder_error(dec, db, ctx);
  }

  return 0;
}

/* utf-32le/be decode, an extension: a surrogate or a value above
 * U+10FFFF is U+FFFD. returns 0, or -1 with an exception pending. */
static int
textdecoder_utf32(TextDecoder* dec, const uint8_t* p, size_t n, BOOL flush, DynBuf* db, JSContext* ctx) {
  for(size_t i = 0; i < n; i++) {
    uint32_t cp;

    dec->buf[dec->buflen++] = p[i];

    if(dec->buflen < 4)
      continue;

    cp = uint32_get_endian(dec->buf, dec->endian);
    dec->buflen = 0;

    if(cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      if(textdecoder_error(dec, db, ctx))
        return -1;
    } else
      textdecoder_put(db, cp);
  }

  if(flush && dec->buflen) {
    dec->buflen = 0;
    return textdecoder_error(dec, db, ctx);
  }

  return 0;
}

/* WHATWG single-byte decode over a tutf8e table: an unmapped byte is
 * U+FFFD, in windows-125x an unmapped 0x80..0x9f is the C1 control.
 * returns 0, or -1 with an exception pending (fatal). */
static int
textdecoder_single(TextDecoder* dec, const uint8_t* p, size_t n, DynBuf* db, JSContext* ctx) {
  TextEncoding code = dec->type_code == WINDOWS_874 ? ISO_8859_11 : dec->type_code == ISO_8859_8_I ? ISO_8859_8 : dec->type_code;
  const uint16_t* table = (const uint16_t*)*tutf8e_coders[code - ISO_8859_1];
  BOOL windows = dec->type_code >= WINDOWS_1250 && dec->type_code <= WINDOWS_1258;

  for(size_t i = 0; i < n; i++) {
    uint32_t c = p[i];

    if(c >= 0x80) {
      c = dec->type_code == WINDOWS_874 && c < 0x98 ? textdecoder_windows_874[c - 0x80] : table[c];

      if(c == 0xffff && dec->type_code == WINDOWS_1255 && p[i] == 0xca)
        c = 0x05ba; /* WHATWG maps it, the unicode.org table does not */

      if(c == 0xffff) {
        if(!(windows && p[i] <= 0x9f)) {
          if(textdecoder_error(dec, db, ctx))
            return -1;

          continue;
        }

        c = p[i];
      }
    }

    textdecoder_put(db, c);
  }

  return 0;
}

/* the bytes of an ArrayBuffer, SharedArrayBuffer, typed array or DataView,
 * none for undefined. returns the buffer to free, JS_UNDEFINED for none,
 * or JS_EXCEPTION with an exception pending. */
static JSValue
textdecoder_input(JSContext* ctx, JSValueConst value, const uint8_t** pptr, size_t* plen) {
  size_t offset = 0, length = 0, size = 0;
  JSValue buf;
  uint8_t* data;

  *pptr = 0;
  *plen = 0;

  if(JS_IsUndefined(value))
    return JS_UNDEFINED;

  if(js_is_arraybuffer(ctx, value) || js_is_sharedarraybuffer(ctx, value)) {
    buf = JS_DupValue(ctx, value);
    length = SIZE_MAX;
  } else if(js_is_typedarray(ctx, value)) {
    buf = JS_GetTypedArrayBuffer(ctx, value, &offset, &length, 0);
  } else if(js_is_dataview(ctx, value)) {
    buf = JS_GetPropertyStr(ctx, value, "buffer");
    offset = js_get_propertystr_uint64(ctx, value, "byteOffset");
    length = js_get_propertystr_uint64(ctx, value, "byteLength");
  } else
    return textcode_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "The \"input\" argument must be an instance of ArrayBuffer or ArrayBufferView");

  if(JS_IsException(buf))
    return buf;

  if(!(data = JS_GetArrayBuffer(ctx, &size, buf)) && JS_HasException(ctx)) {
    JS_FreeValue(ctx, buf);
    return JS_EXCEPTION;
  }

  if(offset > size)
    offset = size;

  *pptr = data + offset;
  *plen = MIN_NUM(length, size - offset);
  return buf;
}

/* the decoded string: db, then the n bytes at tail, BOM removed at the
 * start of a stream. returns the string, or JS_EXCEPTION. */
static JSValue
textdecoder_string(TextDecoder* dec, DynBuf* db, const uint8_t* tail, size_t n, JSContext* ctx) {
  const uint8_t* s = tail;

  if(db->size) {
    dbuf_put(db, tail, n);
    s = db->buf;
    n = db->size;
  }

  if(db->error)
    return JS_ThrowOutOfMemory(ctx);

  if(n && !dec->bom_seen) {
    dec->bom_seen = 1;

    if(!dec->ignore_bom && n >= 3 && !memcmp(s, "\xef\xbb\xbf", 3))
      s += 3, n -= 3;
  }

  return JS_NewStringLen(ctx, (const char*)s, n);
}

static TextDecoder*
js_decoder_data(JSContext* ctx, JSValueConst value) {
  return JS_GetOpaque(value, js_decoder_class_id);
}

static JSValue
js_decoder_get(JSContext* ctx, JSValueConst this_val, int magic) {
  TextDecoder* dec;
  JSValue ret = JS_UNDEFINED;

  if(!(dec = js_decoder_data(ctx, this_val)))
    return ret;

  switch(magic) {
    case DECODER_ENCODING: {
      ret = JS_NewString(ctx, textcode_encodings[dec->type_code]);
      break;
    }
    case DECODER_ENDIANNESS: {
      ret = JS_NewBool(ctx, dec->endian == BIG);
      break;
    }
    case DECODER_BUFFERED: {
      ret = JS_NewUint32(ctx, dec->buflen);
      break;
    }
    case DECODER_FATAL: {
      ret = JS_NewBool(ctx, dec->fatal);
      break;
    }
    case DECODER_IGNOREBOM: {
      ret = JS_NewBool(ctx, dec->ignore_bom);
      break;
    }
  }

  return ret;
}

/* TextDecoder: WHATWG TextDecoder, plus utf-32 and the endian and
 * buffered getters.
 *
 *   new TextDecoder(label = 'utf-8', { fatal, ignoreBOM })
 *
 *   throws RangeError ERR_ENCODING_NOT_SUPPORTED for an unknown label,
 *   TypeError ERR_INVALID_ARG_TYPE when options is not an object */
static JSValue
js_decoder_constructor(JSContext* ctx, JSValueConst new_target, int argc, JSValueConst argv[]) {
  JSValue proto, obj = JS_UNDEFINED;
  TextDecoder* dec;
  int code = UTF8;

  if(!(dec = js_mallocz(ctx, sizeof(TextDecoder))))
    return JS_EXCEPTION;

  if(argc > 0 && !JS_IsUndefined(argv[0])) {
    const char* s;
    size_t len;

    if(!(s = JS_ToCStringLen(ctx, &len, argv[0])))
      goto fail;

    if((code = textcode_lookup(s, len)) < 0) {
      char msg[96];

      snprintf(msg, sizeof(msg), "The \"%.63s\" encoding is not supported", s);
      JS_FreeCString(ctx, s);
      textcode_throw(ctx, TRUE, "ERR_ENCODING_NOT_SUPPORTED", msg);
      goto fail;
    }

    JS_FreeCString(ctx, s);
  }

  if(argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
    if(!JS_IsObject(argv[1])) {
      textcode_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "The \"options\" argument must be of type object");
      goto fail;
    }

    dec->fatal = js_get_propertystr_bool(ctx, argv[1], "fatal");
    dec->ignore_bom = js_get_propertystr_bool(ctx, argv[1], "ignoreBOM");
  }

  dec->type_code = code;
  textdecoder_reset(dec);

  /* using new_target to get the prototype is necessary when the class is extended. */
  proto = JS_GetPropertyStr(ctx, new_target, "prototype");
  if(JS_IsException(proto))
    goto fail;

  if(!JS_IsObject(proto))
    proto = JS_DupValue(ctx, textdecoder_proto);

  obj = JS_NewObjectProtoClass(ctx, proto, js_decoder_class_id);
  JS_FreeValue(ctx, proto);
  if(JS_IsException(obj))
    goto fail;

  JS_SetOpaque(obj, dec);
  return obj;

fail:
  js_free(ctx, dec);
  JS_FreeValue(ctx, obj);
  return JS_EXCEPTION;
}

/* decode(input, { stream }): the string for input, as in WHATWG.
 *
 * without stream: true the next call starts a new stream, and an open
 * sequence at the end is an error.
 *
 *   throws TypeError ERR_INVALID_ARG_TYPE for input other than bytes,
 *   TypeError ERR_ENCODING_INVALID_ENCODED_DATA when fatal */
static JSValue
js_decoder_method(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  TextDecoder* dec;
  JSValue ret = JS_UNDEFINED;

  if(!(dec = js_decoder_data(ctx, this_val)))
    return JS_EXCEPTION;

  switch(magic) {
    case DECODER_DECODE: {
      const uint8_t* ptr;
      size_t len, start = 0, end = 0;
      BOOL stream = FALSE;
      DynBuf db = DBUF_INIT_CTX(ctx);
      JSValue buf;
      int r;

      if(argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        if(!JS_IsObject(argv[1]))
          return textcode_throw(ctx, FALSE, "ERR_INVALID_ARG_TYPE", "The \"options\" argument must be of type object");

        stream = js_get_propertystr_bool(ctx, argv[1], "stream");
      }

      buf = textdecoder_input(ctx, argc > 0 ? argv[0] : JS_UNDEFINED, &ptr, &len);
      if(JS_IsException(buf))
        return buf;

      if(!dec->do_not_flush)
        textdecoder_reset(dec);

      dec->do_not_flush = stream;

      switch((int)dec->type_code) {
        case UTF8: r = textdecoder_utf8(dec, ptr, len, !stream, &db, &start, &end, ctx); break;
        case UTF16LE:
        case UTF16BE: r = textdecoder_utf16(dec, ptr, len, !stream, &db, ctx); break;
        case UTF32LE:
        case UTF32BE: r = textdecoder_utf32(dec, ptr, len, !stream, &db, ctx); break;
        default: r = textdecoder_single(dec, ptr, len, &db, ctx); break;
      }

      if(r < 0) {
        dec->do_not_flush = 0;
        ret = JS_EXCEPTION;
      } else
        ret = textdecoder_string(dec, &db, ptr + start, end - start, ctx);

      dbuf_free(&db);
      JS_FreeValue(ctx, buf);
      break;
    }
  }

  return ret;
}

static void
js_decoder_finalizer(JSRuntime* rt, JSValue val) {
  TextDecoder* dec;

  if((dec = JS_GetOpaque(val, js_decoder_class_id))) {
    js_free_rt(rt, dec);
  }
}

static JSClassDef js_decoder_class = {
    .class_name = "TextDecoder",
    .finalizer = js_decoder_finalizer,
};

static const JSCFunctionListEntry js_decoder_methods[] = {
    JS_CFUNC_MAGIC_DEF("decode", 1, js_decoder_method, DECODER_DECODE),
    JS_CGETSET_ENUMERABLE_DEF("encoding", js_decoder_get, 0, DECODER_ENCODING),
    JS_CGETSET_ENUMERABLE_DEF("fatal", js_decoder_get, 0, DECODER_FATAL),
    JS_CGETSET_ENUMERABLE_DEF("ignoreBOM", js_decoder_get, 0, DECODER_IGNOREBOM),
    JS_CGETSET_MAGIC_DEF("endian", js_decoder_get, 0, DECODER_ENDIANNESS),
    JS_CGETSET_MAGIC_DEF("buffered", js_decoder_get, 0, DECODER_BUFFERED),
    JS_PROP_STRING_DEF("[Symbol.toStringTag]", "TextDecoder", JS_PROP_CONFIGURABLE),
};

enum {
  ENCODER_ENCODING,
  ENCODER_ENDIANNESS,
  ENCODER_BUFFERED,
};

static JSValue
textencoder_typedarray(TextEncoding type_code, const void* x, size_t n, JSContext* ctx) {
  JSValue ret, buf;
  int bits;

  switch(type_code & 0x3) {
    case UTF8: bits = 8; break;
    case UTF16: bits = 16; break;
    case UTF32: bits = 32; break;
    default: return JS_ThrowInternalError(ctx, "%s: TextEncoder: invalid encoding: %d", __func__, type_code);
  }

  buf = JS_NewArrayBufferCopy(ctx, x, n);
  ret = js_typedarray_new(ctx, bits, FALSE, FALSE, buf);
  JS_FreeValue(ctx, buf);
  return ret;
}

static ssize_t
textencoder_encode(TextEncoder* enc, InputBuffer in, Writer wr, JSContext* ctx) {
  uint8_t u8[UTF8_CHAR_LEN_MAX];
  size_t i = 0, written = 0;
  const uint8_t *ptr = inputbuffer_begin(&in), *end = inputbuffer_end(&in), *next;
  int cp;

  /* i counts UTF-16 units, as encodeInto() reports read */
  for(i = 0; ptr < end; ptr = next, i += cp > 0xffff ? 2 : 1) {
    cp = unicode_from_utf8(ptr, end - ptr, &next);

    if(cp == -1)
      break;

    if(enc->char_set == UTF8) {
      if(writer_write(&wr, ptr, next - ptr) < 0)
        break;

      continue;
    }

    if(enc->char_set == UTF16) {
      uint16_t u16[2];
      int len;

      if(!libutf_c32_to_c16(cp, &len, u16)) {
        JS_ThrowInternalError(ctx, "TextEncoder.encode: not a valid code point at (%" PRIu64 ") [%" PRId64 "]: %i", (uint64_t)i, (int64_t)(next - ptr), cp);
        return -1;
      }

      for(int j = 0; j < len; j++)
        uint16_put_endian(u8 + j * 2, u16[j], enc->endian);

      if(writer_write(&wr, u8, len * sizeof(uint16_t)) < 0)
        break;

      continue;
    }

    if(enc->char_set == UTF32) {
      uint32_put_endian(u8, cp, enc->endian);

      if(writer_write(&wr, u8, sizeof(uint32_t)) < 0)
        break;

      continue;
    }

    JS_ThrowInternalError(ctx, "TextEncoder.encode: unknown encoding");
    return -1;
  }

  return i;
}

static TextEncoder*
js_encoder_data(JSContext* ctx, JSValueConst value) {
  return JS_GetOpaque(value, js_encoder_class_id);
}

static JSValue
js_encoder_get(JSContext* ctx, JSValueConst this_val, int magic) {
  TextEncoder* enc;
  JSValue ret = JS_UNDEFINED;

  if(!(enc = js_encoder_data(ctx, this_val)))
    return ret;

  switch(magic) {
    case ENCODER_ENCODING: {
      ret = JS_NewString(ctx, textcode_encodings[enc->type_code]);
      break;
    }
    case ENCODER_ENDIANNESS: {
      ret = JS_NewBool(ctx, enc->endian == BIG);
      break;
    }
    case ENCODER_BUFFERED: {
      ret = JS_NewUint32(ctx, enc->buflen);
      break;
    }
  }

  return ret;
}

static JSValue
js_encoder_constructor(JSContext* ctx, JSValueConst new_target, int argc, JSValueConst argv[]) {
  JSValue proto, obj = JS_UNDEFINED;
  TextEncoder* enc;

  if(!(enc = js_mallocz(ctx, sizeof(TextEncoder))))
    return JS_EXCEPTION;

  /* using new_target to get the prototype is necessary when the class is extended. */
  proto = JS_GetPropertyStr(ctx, new_target, "prototype");
  if(JS_IsException(proto))
    goto fail;

  if(!JS_IsObject(proto))
    proto = textencoder_proto;

  /* using new_target to get the prototype is necessary when the class is extended. */
  obj = JS_NewObjectProtoClass(ctx, proto, js_encoder_class_id);
  JS_FreeValue(ctx, proto);
  if(JS_IsException(obj))
    goto fail;

  uint32_t defaultSize = 1024;

  if(argc > 1)
    JS_ToUint32(ctx, &defaultSize, argv[1]);

  if(argc >= 1) {
    const char* s = JS_ToCString(ctx, argv[0]);

    if(s[case_finds(s, "utf32")] || s[case_finds(s, "utf-32")])
      enc->char_set = UTF32;
    else if(s[case_finds(s, "utf16")] || s[case_finds(s, "utf-16")])
      enc->char_set = UTF16;
    else if(s[case_finds(s, "utf8")] || s[case_finds(s, "utf-8")])
      enc->char_set = UTF8;
    else
      return JS_ThrowInternalError(ctx, "TextEncoder '%s' is invalid s", s);

    if((int)enc->char_set > (int)UTF8)
      if(s[case_finds(s, "be")] || s[case_finds(s, "be")])
        enc->endian = BIG;

    JS_FreeCString(ctx, s);
  } else {
    enc->char_set = (UTFCharset)UTF8;
  }

  JS_SetOpaque(obj, enc);
  return obj;

fail:
  js_free(ctx, enc);
  JS_FreeValue(ctx, obj);
  return JS_EXCEPTION;
}

enum {
  ENCODER_ENCODE,
  ENCODER_ENCODE_INTO,
};

static JSValue
js_encoder_method(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  TextEncoder* enc;
  JSValue ret = JS_UNDEFINED;

  if(!(enc = js_encoder_data(ctx, this_val)))
    return JS_EXCEPTION;

  switch(magic) {
    case ENCODER_ENCODE: {
      InputBuffer in = js_input_chars(ctx, argv[0]);
      DynBuf db = DBUF_INIT_CTX(ctx);

      if(textencoder_encode(enc, in, writer_from_dynbuf(&db), ctx) < 0) {
        ret = JS_EXCEPTION;
        break;
      }

      ret = textencoder_typedarray(enc->type_code, db.buf, db.size, ctx);
      dbuf_free(&db);
      break;
    }
    case ENCODER_ENCODE_INTO: {
      InputBuffer in = js_input_chars(ctx, argv[0]);
      OutputBuffer out = js_output_typedarray(ctx, argv[1]);
      ssize_t read;

      if((read = textencoder_encode(enc, in, writer_from_buf(&out), ctx)) < 0) {
        ret = JS_EXCEPTION;
        break;
      }

      ret = JS_NewObjectProto(ctx, JS_NULL);
      JS_SetPropertyStr(ctx, ret, "read", JS_NewUint32(ctx, read));
      JS_SetPropertyStr(ctx, ret, "written", JS_NewUint32(ctx, out.pos));

      inputbuffer_free(&in, ctx);
      outputbuffer_free(&out, ctx);
      break;
    }
  }

  return ret;
}

/* length of the ASCII run at the start of p, 8 bytes at a time */
static size_t
ascii_span(const uint8_t* p, size_t n) {
  size_t i;
  uint64_t word;

  for(i = 0; i + 8 <= n; i += 8) {
    memcpy(&word, p + i, 8);

    if(word & 0x8080808080808080ULL)
      break;
  }

  while(i < n && p[i] < 0x80)
    i++;

  return i;
}

/* length of the valid UTF-8 sequence at p, 0 when it is invalid or cut
 * off. valid as in WHATWG: no overlong form, no surrogate, <= U+10FFFF.
 *
 *   E2 82 AC  ->  3
 *   ED A0 80  ->  0  (a surrogate)
 */
static size_t
utf8_seqlen(const uint8_t* p, size_t n) {
  uint8_t b = p[0], lower = 0x80, upper = 0xbf;
  size_t i, len;

  if(b < 0x80)
    return 1;

  if(b >= 0xc2 && b <= 0xdf) {
    len = 2;
  } else if(b >= 0xe0 && b <= 0xef) {
    len = 3;
    lower = b == 0xe0 ? 0xa0 : 0x80;
    upper = b == 0xed ? 0x9f : 0xbf;
  } else if(b >= 0xf0 && b <= 0xf4) {
    len = 4;
    lower = b == 0xf0 ? 0x90 : 0x80;
    upper = b == 0xf4 ? 0x8f : 0xbf;
  } else {
    return 0;
  }

  if(len > n || p[1] < lower || p[1] > upper)
    return 0;

  for(i = 2; i < len; i++)
    if((p[i] & 0xc0) != 0x80)
      return 0;

  return len;
}

enum {
  TEXTCODE_IS_ASCII,
  TEXTCODE_IS_UTF8,
};

/**
 * isAscii(view), isUtf8(view): whether the bytes are 7-bit ASCII or
 * valid UTF-8, the base of Node's buffer.isAscii() and buffer.isUtf8().
 *
 *   isUtf8(new Uint8Array([0xe2, 0x82, 0xac]))   -> true
 *   isUtf8(new Uint8Array([0xc0, 0xaf]))         -> false, overlong
 *
 *   ArrayBuffer|view  view  the bytes, a view counts from its offset
 *
 *   returns boolean
 *
 * throws TypeError when view is not an ArrayBuffer or a view.
 * wired in as JS_CFUNC_MAGIC_DEF("isAscii", 1, js_textcode_is, ...).
 */
static JSValue
js_textcode_is(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  InputBuffer in = js_input_buffer(ctx, argv[0]);
  const uint8_t* p = inputbuffer_data(&in);
  size_t i, len, n = inputbuffer_length(&in);

  if(JS_IsException(in.value))
    return JS_EXCEPTION;

  i = ascii_span(p, n);

  if(magic == TEXTCODE_IS_UTF8)
    while(i < n && (len = utf8_seqlen(p + i, n - i)))
      i += len + ascii_span(p + i + len, n - i - len);

  inputbuffer_free(&in, ctx);
  return JS_NewBool(ctx, i == n);
}

/**
 * utf8Offsets(bytes, indices): converts UTF-16 indices into the text
 * that bytes encodes to byte offsets, in place, in one pass.
 *
 *   utf8Offsets(new TextEncoder().encode('aé😀b'), new Uint32Array([1, 2, 4]))
 *     -> Uint32Array [1, 3, 7]
 *
 *   ArrayBuffer|view  bytes    UTF-8, as TextEncoder makes it
 *   Uint32Array       indices  UTF-16 indices, ascending for one pass,
 *                              each one becomes a byte offset
 *
 *   returns Uint32Array        indices
 *
 * an index inside a surrogate pair maps to the start of its code point,
 * one past the end maps to the length of bytes.
 * throws TypeError when bytes is no buffer or indices has no 4-byte
 * elements. wired in as JS_CFUNC_DEF("utf8Offsets", 2, ...).
 */
static JSValue
js_textcode_utf8offsets(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  InputBuffer in = js_input_buffer(ctx, argv[0]);
  const uint8_t* p = inputbuffer_data(&in);
  size_t k, offset, length, bpe, size, n = inputbuffer_length(&in), pos = 0;
  uint32_t* idx;
  uint32_t u16 = 0;
  JSValue buf;

  if(JS_IsException(in.value))
    return JS_EXCEPTION;

  buf = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &length, &bpe);

  if(JS_IsException(buf) || bpe != 4 || !(idx = (uint32_t*)JS_GetArrayBuffer(ctx, &size, buf))) {
    JS_FreeValue(ctx, buf);
    inputbuffer_free(&in, ctx);
    return JS_IsException(buf) ? JS_EXCEPTION : JS_ThrowTypeError(ctx, "argument 2 must be a Uint32Array");
  }

  idx = (uint32_t*)((uint8_t*)idx + offset);

  for(k = 0; k < length / 4; k++) {
    uint32_t target = idx[k];

    /* a smaller index than the last one starts over */
    if(target < u16)
      pos = u16 = 0;

    while(u16 < target && pos < n) {
      size_t len, run;

      if((run = ascii_span(p + pos, MIN_NUM(n - pos, target - u16)))) {
        pos += run;
        u16 += run;
        continue;
      }

      /* an invalid byte counts as one U+FFFD */
      if(!(len = utf8_seqlen(p + pos, n - pos)))
        len = 1;

      if(u16 + (len == 4 ? 2 : 1) > target)
        break;

      pos += len;
      u16 += len == 4 ? 2 : 1;
    }

    idx[k] = pos;
  }

  JS_FreeValue(ctx, buf);
  inputbuffer_free(&in, ctx);
  return JS_DupValue(ctx, argv[1]);
}

static void
textcode_buffer_free(JSRuntime* rt, void* opaque, void* ptr) {
  js_free_rt(rt, ptr);
}

/**
 * encode(string, encoding): the UTF-16 units of string as bytes, for the
 * Node encodings no standard API has, Buffer.from(string, 'latin1').
 *
 *   encode('AéĀ', 'latin1')   -> ArrayBuffer [0x41, 0xe9, 0x00]
 *   encode('A\ud800', 'utf-16le')       -> ArrayBuffer [0x41, 0, 0x00, 0xd8]
 *
 *   string  string    the text, a lone surrogate is kept as its unit
 *   string  encoding  'utf-16le', or 'latin1' and 'ascii' (unit & 255)
 *
 *   returns ArrayBuffer
 *
 * throws RangeError for another encoding.
 * wired in as JS_CFUNC_DEF("encode", 2, js_textcode_encode).
 */
static JSValue
js_textcode_encode(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const uint8_t *s, *p, *end, *next;
  const char* enc;
  size_t len, units = 0, k = 0;
  uint8_t* out;
  BOOL wide;

  if(!(enc = JS_ToCString(ctx, argc > 1 ? argv[1] : JS_UNDEFINED)))
    return JS_EXCEPTION;

  wide = !strcmp(enc, "utf-16le");

  if(!wide && strcmp(enc, "latin1") && strcmp(enc, "ascii")) {
    JS_ThrowRangeError(ctx, "encode: unknown encoding '%s'", enc);
    JS_FreeCString(ctx, enc);
    return JS_EXCEPTION;
  }

  JS_FreeCString(ctx, enc);

  /* cesu8: every UTF-16 unit, lone surrogates too, is its own sequence */
  if(!(s = (const uint8_t*)JS_ToCStringLen2(ctx, &len, argv[0], TRUE)))
    return JS_EXCEPTION;

  for(p = s, end = s + len; p < end; p++)
    units += (*p & 0xc0) != 0x80;

  if(!(out = js_malloc(ctx, (units << wide) + 1))) {
    JS_FreeCString(ctx, (const char*)s);
    return JS_EXCEPTION;
  }

  for(p = s; p < end; p = next) {
    int unit = unicode_from_utf8(p, end - p, &next);

    if(unit < 0) {
      unit = 0xfffd;
      next = p + 1;
    }

    out[k++] = unit & 0xff;

    if(wide)
      out[k++] = unit >> 8;
  }

  JS_FreeCString(ctx, (const char*)s);
  return JS_NewArrayBuffer(ctx, out, k, textcode_buffer_free, 0, FALSE);
}

/**
 * decode(view, encoding): bytes as code points, for the Node encodings
 * whose names WHATWG uses for windows-1252, buffer.toString('latin1').
 *
 *   decode(new Uint8Array([0x41, 0xe9]), 'latin1')   -> 'Aé'
 *   decode(new Uint8Array([0x41, 0xe9]), 'ascii')    -> 'Ai'
 *
 *   ArrayBuffer|view  view      the bytes
 *   string            encoding  'latin1' (byte = code point) or 'ascii'
 *                               (byte & 0x7f)
 *
 *   returns string
 *
 * throws RangeError for another encoding.
 * wired in as JS_CFUNC_DEF("decode", 2, js_textcode_decode).
 */
static JSValue
js_textcode_decode(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  InputBuffer in = js_input_buffer(ctx, argv[0]);
  const uint8_t* p = inputbuffer_data(&in);
  size_t i, k = 0, n = inputbuffer_length(&in);
  const char* enc;
  uint8_t mask, *out;
  JSValue ret = JS_EXCEPTION;

  if(JS_IsException(in.value))
    return JS_EXCEPTION;

  if(!(enc = JS_ToCString(ctx, argc > 1 ? argv[1] : JS_UNDEFINED)))
    goto end;

  mask = !strcmp(enc, "ascii") ? 0x7f : 0xff;

  if(mask == 0xff && strcmp(enc, "latin1")) {
    JS_ThrowRangeError(ctx, "decode: unknown encoding '%s'", enc);
    JS_FreeCString(ctx, enc);
    goto end;
  }

  JS_FreeCString(ctx, enc);

  /* as UTF-8 for JS_NewStringLen, a byte >= 0x80 takes 2 */
  if(!(out = js_malloc(ctx, n * 2 + 1)))
    goto end;

  for(i = 0; i < n; i++) {
    uint8_t c = p[i] & mask;

    if(c < 0x80) {
      out[k++] = c;
    } else {
      out[k++] = 0xc0 | (c >> 6);
      out[k++] = 0x80 | (c & 0x3f);
    }
  }

  ret = JS_NewStringLen(ctx, (const char*)out, k);
  js_free(ctx, out);

end:
  inputbuffer_free(&in, ctx);
  return ret;
}

static void
js_encoder_finalizer(JSRuntime* rt, JSValue val) {
  TextEncoder* enc;

  if((enc = JS_GetOpaque(val, js_encoder_class_id))) {
    js_free_rt(rt, enc);
  }
}

static JSClassDef js_encoder_class = {
    .class_name = "TextEncoder",
    .finalizer = js_encoder_finalizer,
};

static const JSCFunctionListEntry js_encoder_methods[] = {
    JS_CFUNC_MAGIC_DEF("encode", 1, js_encoder_method, ENCODER_ENCODE),
    JS_CFUNC_MAGIC_DEF("encodeInto", 2, js_encoder_method, ENCODER_ENCODE_INTO),
    JS_CGETSET_ENUMERABLE_DEF("encoding", js_encoder_get, 0, ENCODER_ENCODING),
    JS_CGETSET_MAGIC_DEF("endian", js_encoder_get, 0, ENCODER_ENDIANNESS),
    JS_CGETSET_MAGIC_DEF("buffered", js_encoder_get, 0, ENCODER_BUFFERED),
    JS_PROP_STRING_DEF("[Symbol.toStringTag]", "TextEncoder", JS_PROP_CONFIGURABLE),
};

/* terminal cells: width of a string as a terminal draws it, escape
 * sequences cut out. same tables and rules as lib/terminal.js, which
 * keeps its own copy for runtimes without textcode.
 *
 *   cp < 0x20, 0x7f..0x9f   0 cells    combining marks   0 cells
 *   East Asian wide, emoji  2 cells    everything else   1 cell
 */
static const uint32_t cell_wide[][2] = {
    {0x1100, 0x115f},  {0x2e80, 0x303e},  {0x3041, 0x33ff},  {0x3400, 0x4dbf},   {0x4e00, 0x9fff},
    {0xa000, 0xa4cf},  {0xac00, 0xd7a3},  {0xf900, 0xfaff},  {0xfe30, 0xfe6f},   {0xff00, 0xff60},
    {0xffe0, 0xffe6},  {0x1f300, 0x1f64f}, {0x1f680, 0x1f6ff}, {0x1f900, 0x1f9ff}, {0x20000, 0x3fffd},
};

static const uint32_t cell_zero[][2] = {
    {0x300, 0x36f}, {0x200b, 0x200f}, {0x20d0, 0x20ff}, {0xfe00, 0xfe0f}, {0x1ab0, 0x1aff}, {0x1dc0, 0x1dff},
};

/* binary search in sorted ranges, returns 1 when cp is in one of them. */
static int
cell_within(const uint32_t (*r)[2], size_t n, uint32_t cp) {
  size_t lo = 0, hi = n;

  while(lo < hi) {
    size_t mid = (lo + hi) >> 1;

    if(cp < r[mid][0])
      hi = mid;
    else if(cp > r[mid][1])
      lo = mid + 1;
    else
      return 1;
  }

  return 0;
}

/* cells of one code point: 0, 1 or 2. never throws. */
static int
cell_width(uint32_t cp) {
  if(cp >= 0x20 && cp < 0x7f)
    return 1;
  if(cp < 0x20 || (cp >= 0x7f && cp < 0xa0))
    return 0;
  if(cp < 0x300)
    return 1;

  return cell_within(cell_zero, countof(cell_zero), cp) ? 0 : cell_within(cell_wide, countof(cell_wide), cp) ? 2 : 1;
}

/* next code point of UTF-8 text, advances *pp. a bad byte is U+FFFD. */
static uint32_t
cell_next(const uint8_t** pp, const uint8_t* end) {
  const uint8_t* next;
  int cp = unicode_from_utf8(*pp, end - *pp, &next);

  if(cp < 0) {
    ++*pp;
    return 0xfffd;
  }

  *pp = next;
  return cp;
}

/* byte length of the escape sequence at p, 0 when none starts there.
 *
 *   CSI     ESC [ params intermediates final   (ESC [ 31 m)
 *   OSC     ESC ] text, up to BEL or ESC \
 *   DCS..   ESC P, X, ^ or _ text, up to ESC \
 *   other   ESC intermediates final            (ESC 7)
 */
static size_t
cell_ansi(const uint8_t* p, size_t n) {
  size_t i = 2;

  if(n < 2 || p[0] != 0x1b)
    return 0;

  if(p[1] == '[') {
    while(i < n && p[i] >= 0x30 && p[i] <= 0x3f)
      i++;
    while(i < n && p[i] >= 0x20 && p[i] <= 0x2f)
      i++;
    if(i < n && p[i] >= 0x40 && p[i] <= 0x7e)
      return i + 1;
    /* no final byte: ESC [ is the two byte form below */
  } else if(p[1] == ']') {
    while(i < n && p[i] != 0x07 && p[i] != 0x1b)
      i++;
    if(i < n && p[i] == 0x07)
      return i + 1;
    return i + 1 < n && p[i] == 0x1b && p[i + 1] == '\\' ? i + 2 : i;
  } else if(p[1] == 'P' || p[1] == 'X' || p[1] == '^' || p[1] == '_') {
    while(i < n && p[i] != 0x1b)
      i++;
    return i + 1 < n && p[i + 1] == '\\' ? i + 2 : i;
  }

  for(i = 1; i < n && p[i] >= 0x20 && p[i] <= 0x2f;)
    i++;

  return i < n && p[i] >= 0x30 && p[i] <= 0x7e ? i + 1 : 0;
}

/* appends n bytes, none is fine for a NULL buffer. */
static void
cell_put(DynBuf* db, const void* p, size_t n) {
  if(n)
    dbuf_put(db, p, n);
}

/* cells of n bytes of UTF-8, escape sequences count 0. never throws. */
static int64_t
cells_width(const uint8_t* p, size_t n) {
  const uint8_t* end = p + n;
  int64_t w = 0;

  while(p < end) {
    size_t a;

    if(*p < 0x80) {
      if(*p == 0x1b && (a = cell_ansi(p, end - p))) {
        p += a;
        continue;
      }

      w += *p >= 0x20 && *p < 0x7f;
      p++;
      continue;
    }

    w += cell_width(cell_next(&p, end));
  }

  return w;
}

/* a width argument as a cell count: NaN is 0, Infinity is huge. */
static int
cells_arg(JSContext* ctx, int64_t* out, JSValueConst v) {
  double d;

  if(JS_ToFloat64(ctx, &d, v))
    return -1;

  *out = d != d ? 0 : d > 1e15 ? (int64_t)1e15 : d < -1e15 ? (int64_t)-1e15 : (int64_t)d;
  return 0;
}

/**
 * stringWidth(str): cells str takes on a terminal, escape sequences
 * count 0.
 *
 *   stringWidth('\x1b[31m日本\x1b[0m')   -> 4
 *
 *   string  str   any value, converted with String()
 *
 *   returns number
 *
 * same result as the pure JS stringWidth in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("stringWidth", 1, ...).
 */
static JSValue
js_textcode_stringwidth(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const char* s;
  size_t n;
  JSValue ret;

  if(!(s = JS_ToCStringLen(ctx, &n, argv[0])))
    return JS_EXCEPTION;

  ret = JS_NewInt64(ctx, cells_width((const uint8_t*)s, n));
  JS_FreeCString(ctx, s);
  return ret;
}

/**
 * stripAnsi(str): str without its escape sequences.
 *
 *   stripAnsi('\x1b[1mbold\x1b[0m')   -> 'bold'
 *
 *   string  str   any value, converted with String()
 *
 *   returns string
 *
 * CSI, OSC to BEL or ST, DCS/SOS/PM/APC to ST and two byte ESC forms
 * are cut. wired in as JS_CFUNC_DEF("stripAnsi", 1, ...).
 */
static JSValue
js_textcode_stripansi(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const uint8_t *p, *end, *run, *esc;
  const char* s;
  size_t n;
  DynBuf db;
  JSValue ret;

  if(!(s = JS_ToCStringLen(ctx, &n, argv[0])))
    return JS_EXCEPTION;

  p = run = (const uint8_t*)s;
  end = p + n;

  if(!memchr(s, 0x1b, n)) {
    ret = JS_IsString(argv[0]) ? JS_DupValue(ctx, argv[0]) : JS_NewStringLen(ctx, s, n);
    JS_FreeCString(ctx, s);
    return ret;
  }

  dbuf_init_ctx(ctx, &db);

  while((esc = memchr(p, 0x1b, end - p))) {
    size_t a = cell_ansi(esc, end - esc);

    p = esc + 1;

    if(!a)
      continue;

    cell_put(&db, run, esc - run);
    p = run = esc + a;
  }

  cell_put(&db, run, end - run);
  ret = db.error ? JS_ThrowOutOfMemory(ctx) : JS_NewStringLen(ctx, (const char*)db.buf, db.size);

  dbuf_free(&db);
  JS_FreeCString(ctx, s);
  return ret;
}

/* appends the text p..end cut to width cells and marked with ell. escape
 * sequences are kept, a reset follows when there was any. the caller has
 * checked that the text does not fit. never throws, db.error tells OOM. */
static void
cells_cut(DynBuf* db, const uint8_t* p, const uint8_t* end, int64_t width, const uint8_t* ell, size_t en) {
  int64_t ew = cells_width(ell, en), room = width - ew > 0 ? width - ew : 0, w = 0;
  BOOL styled = FALSE;

  while(p < end) {
    const uint8_t* q = p;
    size_t a = *p == 0x1b ? cell_ansi(p, end - p) : 0;
    int cw;

    if(a) {
      cell_put(db, p, a);
      styled = TRUE;
      p += a;
      continue;
    }

    cw = cell_width(cell_next(&q, end));

    if(w + cw > room)
      break;

    cell_put(db, p, q - p);
    w += cw;
    p = q;
  }

  if(styled)
    dbuf_putstr(db, "\x1b[0m");
  if(width >= ew)
    cell_put(db, ell, en);
}

/**
 * truncate(str, width, ellipsis): str cut to width cells, the cut
 * marked with ellipsis. escape sequences are kept, a reset follows
 * when str had any.
 *
 *   truncate('hello world', 6)   -> 'hello…'
 *
 *   string  str       any value, converted with String()
 *   number  width     cells, the ellipsis included
 *   string  ellipsis  default U+2026, left out when width is less
 *
 *   returns string    str itself when it fits
 *
 * same result as the pure JS truncate in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("truncate", 3, ...).
 */
static JSValue
js_textcode_truncate(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  static const char dots[] = "\xe2\x80\xa6";
  const char *s, *ell = dots;
  const uint8_t *p, *end;
  size_t n, en = 3;
  int64_t width;
  DynBuf db;
  JSValue ret = JS_EXCEPTION;

  if(cells_arg(ctx, &width, argc > 1 ? argv[1] : JS_UNDEFINED))
    return JS_EXCEPTION;

  if(!(s = JS_ToCStringLen(ctx, &n, argv[0])))
    return JS_EXCEPTION;

  if(argc > 2 && !JS_IsUndefined(argv[2]) && !(ell = JS_ToCStringLen(ctx, &en, argv[2]))) {
    JS_FreeCString(ctx, s);
    return JS_EXCEPTION;
  }

  p = (const uint8_t*)s;
  end = p + n;

  if(cells_width(p, n) <= width) {
    ret = JS_IsString(argv[0]) ? JS_DupValue(ctx, argv[0]) : JS_NewStringLen(ctx, s, n);
    goto end;
  }

  dbuf_init_ctx(ctx, &db);
  cells_cut(&db, p, end, width, (const uint8_t*)ell, en);

  ret = db.error ? JS_ThrowOutOfMemory(ctx) : JS_NewStringLen(ctx, (const char*)db.buf, db.size);
  dbuf_free(&db);

end:
  if(ell != dots)
    JS_FreeCString(ctx, ell);
  JS_FreeCString(ctx, s);
  return ret;
}

/**
 * truncateLines(lines, width, ellipsis): truncate() of each element of
 * lines, in one call.
 *
 *   truncateLines(['hello world', 'hi'], 6)   -> ['hello…', 'hi']
 *
 *   Array   lines     elements are converted as truncate() does
 *   number  width     cells, the ellipsis included
 *   string  ellipsis  default U+2026
 *
 *   returns string[]  a new array, one string per element
 *
 * throws TypeError when lines is not an array.
 * wired in as JS_CFUNC_DEF("truncateLines", 3, ...).
 */
static JSValue
js_textcode_truncatelines(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  JSValue ret, len, args[3];
  uint32_t n, i;
  int bad;

  if(argc < 1 || !JS_IsArray(ctx, argv[0]))
    return JS_ThrowTypeError(ctx, "lines is not an array");

  len = JS_GetPropertyStr(ctx, argv[0], "length");
  bad = JS_ToUint32(ctx, &n, len);
  JS_FreeValue(ctx, len);

  if(bad)
    return JS_EXCEPTION;

  args[1] = argc > 1 ? argv[1] : JS_UNDEFINED;
  args[2] = argc > 2 ? argv[2] : JS_UNDEFINED;
  ret = JS_NewArray(ctx);

  for(i = 0; i < n; i++) {
    JSValue line = JS_GetPropertyUint32(ctx, argv[0], i), cut;

    args[0] = line;
    cut = js_textcode_truncate(ctx, JS_UNDEFINED, 3, args);
    JS_FreeValue(ctx, line);

    if(JS_IsException(cut) || JS_SetPropertyUint32(ctx, ret, i, cut) < 0) {
      JS_FreeValue(ctx, ret);
      return JS_EXCEPTION;
    }
  }

  return ret;
}

/* one cell of a fitted table */
typedef struct {
  const char* s; /* borrowed: valid until JS_FreeCString, NULL when not loaded */
  size_t len;    /* bytes of s, or of the cut text */
  int64_t w;     /* cells it takes */
  BOOL cut;      /* the text lives in the arena at off, not in s */
  size_t off;
} FitCell;

/* the rows make() returned, the dropped columns left out */
typedef struct {
  FitCell* cells; /* nrows * ncols, row after row */
  uint32_t nrows, ncols;
} FitGrid;

static BOOL
fit_gone(const int64_t* gone, size_t n, int64_t i) {
  while(n--)
    if(gone[n] == i)
      return TRUE;

  return FALSE;
}

/* how many of the dropped columns lie before column i */
static int64_t
fit_before(const int64_t* gone, size_t n, int64_t i) {
  int64_t c = 0;

  while(n--)
    c += gone[n] < i;

  return c;
}

static const uint8_t*
fit_text(const FitCell* c, const DynBuf* arena) {
  return c->cut ? arena->buf + c->off : (const uint8_t*)c->s;
}

static void
fit_free(JSContext* ctx, FitGrid* g) {
  size_t i, n = (size_t)g->nrows * g->ncols;

  for(i = 0; i < n; i++)
    if(g->cells[i].s)
      JS_FreeCString(ctx, g->cells[i].s);

  js_free(ctx, g->cells);
  g->cells = 0;
}

/* length of an array or array-like. returns 0, or -1 with an exception pending. */
static int
fit_length(JSContext* ctx, JSValueConst obj, uint32_t* n) {
  JSValue len = JS_GetPropertyStr(ctx, obj, "length");
  int bad = JS_ToUint32(ctx, n, len);

  JS_FreeValue(ctx, len);
  return bad ? -1 : 0;
}

/* reads rows, the array make() returned, into g without the columns in
 * gone. returns 0, or -1 with an exception pending and g empty. */
static int
fit_load(JSContext* ctx, JSValueConst rows, const int64_t* gone, size_t ngone, FitGrid* g) {
  uint32_t nrows, len0, j, k;
  JSValue row;

  g->cells = 0;
  g->nrows = g->ncols = 0;

  if(!JS_IsArray(ctx, rows))
    return JS_ThrowTypeError(ctx, "make() did not return an array"), -1;

  if(fit_length(ctx, rows, &nrows))
    return -1;

  if(!nrows)
    return JS_ThrowTypeError(ctx, "make() returned no rows"), -1;

  row = JS_GetPropertyUint32(ctx, rows, 0);

  if(JS_IsException(row) || fit_length(ctx, row, &len0)) {
    JS_FreeValue(ctx, row);
    return -1;
  }

  JS_FreeValue(ctx, row);

  for(j = 0; j < len0; j++)
    g->ncols += !fit_gone(gone, ngone, j);

  if(g->ncols && nrows > SIZE_MAX / sizeof(FitCell) / g->ncols)
    return JS_ThrowRangeError(ctx, "table too large"), -1;

  if(!(g->cells = js_mallocz(ctx, sizeof(FitCell) * ((size_t)nrows * g->ncols + 1))))
    return -1;

  g->nrows = nrows;

  for(k = 0; k < nrows; k++) {
    FitCell* c = &g->cells[(size_t)k * g->ncols];

    row = JS_GetPropertyUint32(ctx, rows, k);

    if(JS_IsException(row))
      goto fail;

    for(j = 0; j < len0; j++) {
      JSValue cell;

      if(fit_gone(gone, ngone, j))
        continue;

      cell = JS_GetPropertyUint32(ctx, row, j);
      c->s = JS_IsException(cell) ? 0 : JS_ToCStringLen(ctx, &c->len, cell);
      JS_FreeValue(ctx, cell);

      if(!c->s) {
        JS_FreeValue(ctx, row);
        goto fail;
      }

      c->w = cells_width((const uint8_t*)c->s, c->len);
      c++;
    }

    JS_FreeValue(ctx, row);
  }

  return 0;

fail:
  fit_free(ctx, g);
  return -1;
}

/* widest cell of each column. */
static void
fit_widths(const FitGrid* g, int64_t* colw) {
  uint32_t j, k;

  for(j = 0; j < g->ncols; j++)
    colw[j] = 0;

  for(k = 0; k < g->nrows; k++)
    for(j = 0; j < g->ncols; j++)
      if(g->cells[(size_t)k * g->ncols + j].w > colw[j])
        colw[j] = g->cells[(size_t)k * g->ncols + j].w;
}

/* appends the table as text: columns two spaces apart, padded to their widest
 * cell. a column below the header made only of 0-9 . , k M G % - is padded on
 * the left, the others on the right, trailing spaces of a line are cut.
 * colw and num are scratch, one entry per column. */
static void
fit_emit(DynBuf* out, const FitGrid* g, const DynBuf* arena, int64_t* colw, int64_t* num) {
  uint32_t j, k;

  fit_widths(g, colw);

  for(j = 0; j < g->ncols; j++) {
    num[j] = j > 0;

    for(k = 1; k < g->nrows && num[j]; k++) {
      const FitCell* c = &g->cells[(size_t)k * g->ncols + j];
      const uint8_t* p = fit_text(c, arena);
      size_t i;

      for(i = 0; i < c->len; i++)
        if(!((p[i] >= '0' && p[i] <= '9') || p[i] == '.' || p[i] == ',' || p[i] == 'k' || p[i] == 'M' || p[i] == 'G' || p[i] == '%' || p[i] == '-')) {
          num[j] = 0;
          break;
        }
    }
  }

  for(k = 0; k < g->nrows; k++) {
    size_t start = out->size;

    for(j = 0; j < g->ncols; j++) {
      const FitCell* c = &g->cells[(size_t)k * g->ncols + j];
      int64_t fill = colw[j] - c->w;

      if(j)
        cell_put(out, "  ", 2);

      if(num[j] && k)
        for(; fill > 0; fill--)
          dbuf_putc(out, ' ');

      cell_put(out, fit_text(c, arena), c->len);

      if(!(num[j] && k))
        for(; fill > 0; fill--)
          dbuf_putc(out, ' ');
    }

    while(out->size > start && out->buf[out->size - 1] == ' ')
      out->size--;

    if(k + 1 < g->nrows)
      dbuf_putc(out, '\n');
  }
}

/* one try of fitTable with meters of bar cells. appends the text to out when
 * the table fits or last is set, and sets *fits. returns 0, 1 when the next
 * bar should be tried, or -1 with an exception pending.
 *
 * made holds what make returned for 6, 3 and 0: make runs once per bar, the
 * rows are only read, so a try after a column was dropped reuses them. */
static int
fit_try(JSContext* ctx, int64_t width, JSValueConst make, JSValue* made, int bar, const int64_t* flex, size_t nflex, const int64_t* gone, size_t ngone, BOOL last, DynBuf* out, BOOL* fits) {
  static const uint8_t dots[] = "\xe2\x80\xa6";
  int64_t *v, *colw, *tgt, *cols, over, total;
  size_t i, j, k, ncf = 0;
  JSValue* rows = &made[bar == 6 ? 0 : bar == 3 ? 1 : 2];
  JSValue arg = JS_NewInt32(ctx, bar);
  FitGrid g;
  DynBuf arena;
  int ret = -1;

  if(JS_IsUndefined(*rows)) {
    JSValue r = JS_Call(ctx, make, JS_UNDEFINED, 1, &arg);

    if(JS_IsException(r))
      return -1;

    *rows = r;
  }

  if(fit_load(ctx, *rows, gone, ngone, &g))
    return -1;

  dbuf_init_ctx(ctx, &arena);

  /* colw, tgt (cut width, -1 when the column is not flexible), cols (the flexible ones), num */
  if(!(v = js_malloc(ctx, sizeof(int64_t) * 4 * (g.ncols + 1))))
    goto end;

  colw = v;
  tgt = v + g.ncols + 1;
  cols = tgt + g.ncols + 1;

  for(j = 0; j < g.ncols; j++)
    tgt[j] = -1;

  for(i = 0; i < nflex; i++) {
    int64_t m = flex[i] - fit_before(gone, ngone, flex[i]);

    if(fit_gone(gone, ngone, flex[i]) || m < 0 || m >= g.ncols || tgt[m] >= 0)
      continue;

    tgt[m] = 0;
    cols[ncf++] = m;
  }

  fit_widths(&g, colw);

  for(total = 2 * ((int64_t)g.ncols - 1), j = 0; j < g.ncols; j++)
    total += colw[j];

  over = width > 0 ? total - width : 0;

  if(over <= 0) {
    *fits = TRUE;
    fit_emit(out, &g, &arena, colw, cols + g.ncols + 1);
    ret = 0;
    goto end;
  }

  if(bar != 0 && (!ncf || colw[cols[0]] - over < 24)) {
    ret = 1;
    goto end;
  }

  for(i = 0; i < ncf; i++)
    tgt[cols[i]] = colw[cols[i]];

  /* the widest flexible column gives up a cell at a time, down to its header (at least 6) */
  while(over > 0) {
    int64_t best = -1;

    for(i = 0; i < ncf; i++) {
      int64_t min = g.cells[cols[i]].w > 6 ? g.cells[cols[i]].w : 6;

      if(tgt[cols[i]] > min && (best < 0 || tgt[cols[i]] > tgt[best]))
        best = cols[i];
    }

    if(best < 0)
      break;

    tgt[best]--;
    over--;
  }

  for(k = 1; k < g.nrows; k++)
    for(i = 0; i < ncf; i++) {
      FitCell* c = &g.cells[k * g.ncols + cols[i]];
      const uint8_t* p = (const uint8_t*)c->s;
      size_t off = arena.size;

      if(c->w <= tgt[cols[i]])
        continue;

      cells_cut(&arena, p, p + c->len, tgt[cols[i]], dots, 3);

      c->cut = TRUE;
      c->off = off;
      c->len = arena.size - off;
      c->w = cells_width(arena.buf + off, c->len);
    }

  if(arena.error) {
    JS_ThrowOutOfMemory(ctx);
    goto end;
  }

  *fits = over <= 0;

  if(*fits || last)
    fit_emit(out, &g, &arena, colw, cols + g.ncols + 1);

  ret = 0;

end:
  js_free(ctx, v);
  dbuf_free(&arena);
  fit_free(ctx, &g);
  return ret;
}

/* an integer or an array of integers argument. an undefined one is [0] when
 * dflt is set, else empty. returns 0 with *out from js_malloc, or -1 with an
 * exception pending. */
static int
fit_ints(JSContext* ctx, JSValueConst v, BOOL dflt, int64_t** out, size_t* n) {
  uint32_t len = 1, i;
  int64_t* a;

  if(JS_IsUndefined(v))
    len = dflt;
  else if(JS_IsArray(ctx, v) && fit_length(ctx, v, &len))
    return -1;

  if(!(a = js_mallocz(ctx, sizeof(int64_t) * (len + 1))))
    return -1;

  for(i = 0; i < len; i++) {
    JSValue e = JS_IsArray(ctx, v) ? JS_GetPropertyUint32(ctx, v, i) : JS_DupValue(ctx, v);
    int bad = JS_IsException(e) || JS_ToInt64(ctx, &a[i], e);

    JS_FreeValue(ctx, e);

    if(bad) {
      js_free(ctx, a);
      return -1;
    }
  }

  *out = a;
  *n = len;
  return 0;
}

/**
 * fitTable(width, make, flex, drop): a table that fits width cells.
 *
 *   fitTable(80, bar => rows(bar), [5], [4, 3])   -> 'Model  Rate ...'
 *
 *   number    width  cells the table may take, 0 for no limit
 *   function  make   make(bar) returns the rows, header first, with meters of bar cells
 *   number[]  flex   columns that may shrink, one number is fine, default 0
 *   number[]  drop   columns that go one by one when shrinking is not enough
 *
 *   returns string   rows joined by newlines, columns two spaces apart
 *
 * make is called with 6, 3 and 0 until the table fits, once for each, also
 * when columns are dropped and the tries start again. flex columns give up
 * cells, the widest first, down to their header width (at least 6), cut as
 * truncate() cuts. a column below the header made only of 0-9 . , k M G % -
 * lines up on the right. flex and drop count the columns make returns.
 *
 * throws what make throws, TypeError when make is not a function or returns
 * no rows. same result as the pure JS fitTable in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("fitTable", 4, ...).
 */
static JSValue
js_textcode_fittable(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  int64_t width, *flex = 0, *drop = 0, *gone = 0;
  size_t nflex = 0, ndrop = 0, ngone = 0, i;
  JSValue ret = JS_EXCEPTION, made[3] = {JS_UNDEFINED, JS_UNDEFINED, JS_UNDEFINED};
  BOOL fits = FALSE;
  DynBuf out;

  if(cells_arg(ctx, &width, argc > 0 ? argv[0] : JS_UNDEFINED))
    return JS_EXCEPTION;

  if(argc < 2 || !JS_IsFunction(ctx, argv[1]))
    return JS_ThrowTypeError(ctx, "make is not a function");

  if(fit_ints(ctx, argc > 2 ? argv[2] : JS_UNDEFINED, TRUE, &flex, &nflex))
    return JS_EXCEPTION;

  if(fit_ints(ctx, argc > 3 ? argv[3] : JS_UNDEFINED, FALSE, &drop, &ndrop))
    goto end;

  if(!(gone = js_malloc(ctx, sizeof(int64_t) * (ndrop + 1))))
    goto end;

  dbuf_init_ctx(ctx, &out);

  for(;;) {
    BOOL last;
    int r;

    fits = FALSE;

    for(i = 0; i < ndrop && fit_gone(gone, ngone, drop[i]); i++) {}

    last = i == ndrop;

    for(r = 1, i = 0; i < 3 && r == 1; i++)
      r = fit_try(ctx, width, argv[1], made, i == 0 ? 6 : i == 1 ? 3 : 0, flex, nflex, gone, ngone, last, &out, &fits);

    if(r < 0)
      goto done;

    if(fits || last)
      break;

    for(i = 0; fit_gone(gone, ngone, drop[i]); i++) {}

    gone[ngone++] = drop[i];
  }

  ret = out.error ? JS_ThrowOutOfMemory(ctx) : JS_NewStringLen(ctx, (const char*)out.buf, out.size);

done:
  dbuf_free(&out);
end:
  for(i = 0; i < 3; i++)
    JS_FreeValue(ctx, made[i]);
  js_free(ctx, flex);
  js_free(ctx, drop);
  js_free(ctx, gone);
  return ret;
}

/* what wrap() carries while it fills lines */
typedef struct {
  JSContext* ctx;
  DynBuf line, open, tmp;
  int64_t lw;
  JSValue lines;
  uint32_t count;
} WrapState;

/* SGR sequences in effect at the end of p, appended to out.
 * ESC [ m and ESC [ 0 m reset, anything else adds up. */
static void
wrap_active(DynBuf* out, const uint8_t* p, size_t n) {
  size_t i = 0;

  while(i + 2 < n) {
    size_t j;

    if(p[i] != 0x1b || p[i + 1] != '[') {
      i++;
      continue;
    }

    for(j = i + 2; j < n && ((p[j] >= '0' && p[j] <= '9') || p[j] == ';');)
      j++;

    if(j >= n || p[j] != 'm') {
      i++;
      continue;
    }

    j++;

    if(j - i == 3 || (j - i == 4 && p[i + 2] == '0'))
      out->size = 0;
    else
      cell_put(out, p + i, j - i);

    i = j;
  }
}

/* the run of spaces before a tail of SGR sequences at the end of p,
 * as the range [*from, *to). trailing spaces after the last SGR
 * sequence count too, the range is empty when there are none. */
static void
wrap_trim(const uint8_t* p, size_t n, size_t* from, size_t* to) {
  size_t t = n, s;

  while(t >= 3 && p[t - 1] == 'm') {
    for(s = t - 1; s > 0 && ((p[s - 1] >= '0' && p[s - 1] <= '9') || p[s - 1] == ';');)
      s--;

    if(s < 2 || p[s - 1] != '[' || p[s - 2] != 0x1b)
      break;

    t = s - 2;
  }

  for(*from = t; *from > 0 && p[*from - 1] == ' ';)
    --*from;

  *to = t;
}

/* pushes the line, trailing spaces cut, to the result. -1 on error. */
static int
wrap_emit(WrapState* w) {
  size_t from, to;
  JSValue s;

  wrap_trim(w->line.buf, w->line.size, &from, &to);
  w->tmp.size = 0;
  cell_put(&w->tmp, w->line.buf, from);
  cell_put(&w->tmp, w->line.buf + to, w->line.size - to);

  if(w->tmp.error || JS_IsException(s = JS_NewStringLen(w->ctx, w->tmp.size ? (const char*)w->tmp.buf : "", w->tmp.size)))
    return -1;

  JS_SetPropertyUint32(w->ctx, w->lines, w->count++, s);
  return 0;
}

/* ends the line, a style still on is closed and starts the next line. */
static int
wrap_flush(WrapState* w) {
  w->open.size = 0;
  wrap_active(&w->open, w->line.buf, w->line.size);

  if(w->open.size)
    dbuf_putstr(&w->line, "\x1b[0m");

  if(wrap_emit(w))
    return -1;

  w->line.size = 0;
  cell_put(&w->line, w->open.buf, w->open.size);
  w->lw = 0;
  return w->line.error ? -1 : 0;
}

/* JS trimEnd() whitespace, as a code point. */
static int
wrap_space(uint32_t cp) {
  return cp == ' ' || (cp >= 9 && cp <= 13) || cp == 0xa0 || cp == 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp == 0x2028 || cp == 0x2029 ||
         cp == 0x202f || cp == 0x205f || cp == 0x3000 || cp == 0xfeff;
}

/* bytes of word up to its last character that is not whitespace. */
static size_t
wrap_trimmed(const uint8_t* word, size_t n) {
  const uint8_t *p = word, *end = word + n;
  size_t last = 0;

  while(p < end) {
    if(!wrap_space(cell_next(&p, end)))
      last = p - word;
  }

  return last;
}

/* one word onto the line, a word wider than width is cut over lines.
 * -1 on error. */
static int
wrap_word(WrapState* w, const uint8_t* word, size_t n, int64_t width) {
  int64_t ww = cells_width(word, n);

  if(w->lw && w->lw + ww > width && w->lw + cells_width(word, wrap_trimmed(word, n)) > width && wrap_flush(w))
    return -1;

  while(ww > width) {
    const uint8_t *p = word, *end = word + n;
    int64_t hw = 0;

    while(p < end) {
      const uint8_t* q = p;
      size_t a = *p == 0x1b ? cell_ansi(p, end - p) : 0;
      int cw;

      if(a) {
        p += a;
        continue;
      }

      cw = cell_width(cell_next(&q, end));

      if(hw + cw > width - w->lw) {
        /* a cell wider than an empty line still goes onto it */
        if(!hw && !w->lw)
          p = q, hw = cw;

        break;
      }

      hw += cw;
      p = q;
    }

    if(p == word) {
      if(wrap_flush(w))
        return -1;
      continue;
    }

    cell_put(&w->line, word, p - word);
    w->lw += hw;
    n -= p - word;
    word = p;
    ww = cells_width(word, n);

    if(wrap_flush(w))
      return -1;
  }

  cell_put(&w->line, word, n);
  w->lw += ww;
  return w->line.error ? -1 : 0;
}

/**
 * wrap(str, width): lines of at most width cells, broken after spaces.
 *
 *   wrap('one two three', 7)   -> ['one two', 'three']
 *
 *   string  str    any value, converted with String(), newlines kept
 *   number  width  cells, at least 1
 *
 *   returns string[]
 *
 * a word wider than width is split. a color that runs over a break is
 * closed at the line end and opened again on the next line. same
 * result as the pure JS wrap in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("wrap", 2, ...).
 */
static JSValue
js_textcode_wrap(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const uint8_t *p, *end, *para;
  const char* s;
  size_t n;
  int64_t width;
  WrapState w = {ctx};
  JSValue ret = JS_EXCEPTION;

  if(cells_arg(ctx, &width, argc > 1 ? argv[1] : JS_UNDEFINED))
    return JS_EXCEPTION;

  if(!(s = JS_ToCStringLen(ctx, &n, argv[0])))
    return JS_EXCEPTION;

  if(width < 1)
    width = 1;

  p = (const uint8_t*)s;
  end = p + n;
  w.lines = JS_NewArray(ctx);
  dbuf_init_ctx(ctx, &w.line);
  dbuf_init_ctx(ctx, &w.open);
  dbuf_init_ctx(ctx, &w.tmp);

  for(;;) {
    const uint8_t* stop;

    para = p;
    stop = memchr(p, '\n', end - p);
    stop = stop ? stop : end;

    w.line.size = 0;
    w.lw = 0;

    /* words end after a space, an empty paragraph is one empty word */
    for(p = para; p < stop || p == para;) {
      const uint8_t* word = p;

      while(p < stop && *p != ' ')
        p++;
      if(p < stop)
        p++;

      if(wrap_word(&w, word, p - word, width))
        goto end;
      if(p == word)
        break;
    }

    if(wrap_emit(&w))
      goto end;

    if(stop == end)
      break;

    p = stop + 1;
  }

  if(!w.line.error && !w.open.error) {
    ret = w.lines;
    w.lines = JS_UNDEFINED;
  } else
    JS_ThrowOutOfMemory(ctx);

end:
  JS_FreeValue(ctx, w.lines);
  dbuf_free(&w.line);
  dbuf_free(&w.open);
  dbuf_free(&w.tmp);
  JS_FreeCString(ctx, s);
  return ret;
}

/* grapheme clusters: the characters a user sees, as a cursor steps over them.
 * a compact UAX 29: no break before a combining mark, variation selector,
 * ZWNJ, ZWJ or emoji modifier, none inside CR LF, a ZWJ emoji sequence, a
 * pair of regional indicators or a Hangul syllable, every other place breaks.
 * same rules as lib/terminal.js, which keeps its own copy.
 */
static const uint32_t gc_extend[][2] = {
    {0x300, 0x36f},   {0x483, 0x489},   {0x591, 0x5bd},   {0x5bf, 0x5bf},   {0x5c1, 0x5c2},   {0x610, 0x61a},   {0x64b, 0x65f},
    {0x670, 0x670},   {0x6d6, 0x6dc},   {0xe31, 0xe31},   {0xe34, 0xe3a},   {0xe47, 0xe4e},   {0x1ab0, 0x1aff}, {0x1dc0, 0x1dff},
    {0x200c, 0x200d}, {0x20d0, 0x20ff}, {0x3099, 0x309a}, {0xfe00, 0xfe0f}, {0xfe20, 0xfe2f}, {0x1f3fb, 0x1f3ff}, {0xe0020, 0xe007f}, {0xe0100, 0xe01ef},
};

static const uint32_t gc_pict[][2] = {
    {0xa9, 0xa9},       {0xae, 0xae},       {0x203c, 0x203c},   {0x2049, 0x2049},   {0x2122, 0x2122},   {0x2139, 0x2139},   {0x2194, 0x21aa},
    {0x231a, 0x23ff},   {0x24c2, 0x24c2},   {0x25aa, 0x25fe},   {0x2600, 0x27bf},   {0x2934, 0x2935},   {0x2b05, 0x2b55},   {0x3030, 0x3030},
    {0x303d, 0x303d},   {0x3297, 0x3297},   {0x3299, 0x3299},   {0x1f000, 0x1faff},
};

/* Hangul class of cp: 1 L, 2 V, 3 T, 4 LV, 5 LVT, 0 none. */
static int
gc_hangul(uint32_t cp) {
  if(cp >= 0x1100 && cp <= 0x115f)
    return 1;
  if(cp >= 0x1160 && cp <= 0x11a7)
    return 2;
  if(cp >= 0x11a8 && cp <= 0x11ff)
    return 3;
  if(cp >= 0xac00 && cp <= 0xd7a3)
    return (cp - 0xac00) % 28 ? 5 : 4;
  return 0;
}

static int
gc_control(uint32_t cp) {
  return cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || cp == 0x2028 || cp == 0x2029;
}

/* 1 when a cluster boundary lies before cps[i], 0 < i < n. */
static int
gc_break(const uint32_t* cps, size_t i) {
  uint32_t a = cps[i - 1], b = cps[i];
  int ha, hb;

  if(a == '\r' && b == '\n')
    return 0;
  if(gc_control(a) || gc_control(b))
    return 1;
  if(cell_within(gc_extend, countof(gc_extend), b))
    return 0;

  if(a == 0x200d && cell_within(gc_pict, countof(gc_pict), b)) {
    size_t k = i - 1;

    while(k > 0 && cell_within(gc_extend, countof(gc_extend), cps[k - 1]) && cps[k - 1] != 0x200d)
      k--;
    if(k > 0 && cell_within(gc_pict, countof(gc_pict), cps[k - 1]))
      return 0;
  }

  if(a >= 0x1f1e6 && a <= 0x1f1ff && b >= 0x1f1e6 && b <= 0x1f1ff) {
    size_t k = i, run = 0;

    while(k > 0 && cps[k - 1] >= 0x1f1e6 && cps[k - 1] <= 0x1f1ff) {
      run++;
      k--;
    }
    return run % 2 == 0;
  }

  ha = gc_hangul(a);
  hb = gc_hangul(b);

  if(ha && hb) {
    if(ha == 1 && hb != 3)
      return 0;
    if((ha == 4 || ha == 2) && (hb == 2 || hb == 3))
      return 0;
    if((ha == 5 || ha == 3) && hb == 3)
      return 0;
  }

  return 1;
}

/**
 * prevCluster(str, pos), nextCluster(str, pos): the UTF-16 index of the
 * character boundary before / after pos, what Backspace and the arrow keys
 * step over.
 *
 *   nextCluster('éx', 0)   -> 2     e and its accent are one
 *   prevCluster('a👨‍👩‍👧', 9)     -> 1     the family is one
 *
 *   string  str   any value, converted with String()
 *   number  pos   UTF-16 index, clamped to 0..str.length
 *
 *   returns number, 0 or str.length at the ends
 *
 * a pos inside a cluster gives its start or end. wired in as
 * JS_CFUNC_MAGIC_DEF("prevCluster"/"nextCluster", 2, ...), magic 0 is prev.
 */
static JSValue
js_textcode_cluster(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  const uint8_t *p, *end;
  const char* s;
  uint32_t *cps, *off;
  size_t n, count = 0, i;
  int64_t pos = 0;
  JSValue ret;

  if(!(s = JS_ToCStringLen(ctx, &n, argv[0])))
    return JS_EXCEPTION;

  if(argc > 1 && cells_arg(ctx, &pos, argv[1])) {
    JS_FreeCString(ctx, s);
    return JS_EXCEPTION;
  }

  /* n bytes hold at most n code points, off has one more entry for the end */
  cps = js_malloc(ctx, (2 * n + 1) * sizeof(uint32_t));

  if(!cps) {
    JS_FreeCString(ctx, s);
    return JS_EXCEPTION;
  }

  off = cps + n;
  off[0] = 0;
  p = (const uint8_t*)s;
  end = p + n;

  while(p < end) {
    uint32_t cp = cell_next(&p, end);

    cps[count] = cp;
    off[count + 1] = off[count] + (cp >= 0x10000 ? 2 : 1);
    count++;
  }

  if(magic == 0) {
    /* the cluster holding the unit before pos starts at the boundary */
    i = 0;

    while(i + 1 < count && off[i + 1] < pos)
      i++;
    while(i > 0 && !gc_break(cps, i))
      i--;
    if(pos <= 0)
      i = 0;
  } else {
    /* the cluster holding pos ends at the boundary */
    i = 0;

    while(i < count && off[i + 1] <= pos)
      i++;
    if(i < count) {
      i++;
      while(i < count && !gc_break(cps, i))
        i++;
    }
  }

  ret = JS_NewUint32(ctx, off[i]);
  js_free(ctx, cps);
  JS_FreeCString(ctx, s);
  return ret;
}

/**
 * layoutInput(prefixes, text, cursor, columns): the rows an edited text takes
 * on a terminal, and where the cursor is in them.
 *
 *   layoutInput(['> ', '. '], 'ab\ncd', 4, 80)
 *     -> { lines: ['> ab', '. cd'], row: 1, col: 3 }
 *
 *   string[]  prefixes  [first, cont = ''], first starts the text, cont each
 *                       line after a newline in it
 *   string    text      the edited text, may hold newlines
 *   number    cursor    UTF-16 index into text
 *   number    columns   cells a row may take
 *
 *   returns { lines: string[], row: number, col: number }
 *
 * a row is cut before the character that would pass columns. a cursor at the
 * end of a full row sits at the start of the next one. a cursor inside a
 * surrogate pair or past the text stays at row 0, col 0 unless it is at the
 * end. a lone surrogate in text comes back as U+FFFD. same result as the
 * pure JS layoutInput in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("layoutInput", 4, ...).
 */
static JSValue
js_textcode_layoutinput(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const uint8_t *p, *end;
  const char *text = 0, *own[2] = {0, 0}, *pre[2] = {"", ""};
  size_t n = 0, plen[2] = {0, 0}, i;
  int64_t cursor = 0, columns = 0, w = 0, g = 0, row = 0, col = 0;
  uint32_t count = 0;
  DynBuf cur;
  JSValue lines = JS_UNDEFINED, ret = JS_EXCEPTION;
  BOOL full = FALSE;

  if(argc < 4)
    return JS_ThrowTypeError(ctx, "layoutInput(prefixes, text, cursor, columns)");

  for(i = 0; i < 2; i++) {
    JSValue e = JS_GetPropertyUint32(ctx, argv[0], i);

    if(JS_IsException(e))
      goto fail;

    if(!JS_IsUndefined(e)) {
      own[i] = JS_ToCStringLen(ctx, &plen[i], e);

      if(own[i])
        pre[i] = own[i];
    }

    JS_FreeValue(ctx, e);

    if(!JS_IsUndefined(e) && !own[i])
      goto fail;
  }

  if(!(text = JS_ToCStringLen(ctx, &n, argv[1])) || cells_arg(ctx, &cursor, argv[2]) || cells_arg(ctx, &columns, argv[3]))
    goto fail;

  dbuf_init_ctx(ctx, &cur);
  lines = JS_NewArray(ctx);

  if(JS_IsException(lines))
    goto done;

  /* the first line starts with the first prefix, the others with cont */
  cell_put(&cur, pre[0], plen[0]);
  w = cells_width((const uint8_t*)pre[0], plen[0]);
  p = (const uint8_t*)text;
  end = p + n;
  full = FALSE;

  for(;;) {
    const uint8_t* at = p;
    uint32_t cp = p < end ? cell_next(&p, end) : '\n';
    BOOL last = at == end;

    if(cp == '\n') {
      /* the end of a line: a cursor here sits after its last character */
      if(g == cursor) {
        if(w >= columns) {
          JSValue v = JS_NewStringLen(ctx, (const char*)cur.buf, cur.size);

          if(JS_IsException(v) || JS_SetPropertyUint32(ctx, lines, count++, v) < 0)
            goto done;

          cur.size = 0;
          w = 0;
        }

        row = count;
        col = w;
      }

      {
        JSValue v = JS_NewStringLen(ctx, (const char*)cur.buf, cur.size);

        if(JS_IsException(v) || JS_SetPropertyUint32(ctx, lines, count++, v) < 0)
          goto done;
      }

      if(last)
        break;

      cur.size = 0;
      cell_put(&cur, pre[1], plen[1]);
      w = cells_width((const uint8_t*)pre[1], plen[1]);
      g++;
      continue;
    }

    {
      int cw = cell_width(cp);

      if(w + cw > columns) {
        JSValue v = JS_NewStringLen(ctx, (const char*)cur.buf, cur.size);

        if(JS_IsException(v) || JS_SetPropertyUint32(ctx, lines, count++, v) < 0)
          goto done;

        cur.size = 0;
        w = 0;
      }

      if(g == cursor) {
        row = count;
        col = w;
      }

      cell_put(&cur, at, p - at);
      w += cw;
      g += cp >= 0x10000 ? 2 : 1;
    }
  }

  ret = JS_NewObject(ctx);

  if(!JS_IsException(ret)) {
    JS_SetPropertyStr(ctx, ret, "lines", lines);
    JS_SetPropertyStr(ctx, ret, "row", JS_NewInt64(ctx, row));
    JS_SetPropertyStr(ctx, ret, "col", JS_NewInt64(ctx, col));
    lines = JS_UNDEFINED;
  }

done:
  if(cur.error && !JS_IsException(ret))
    ret = JS_ThrowOutOfMemory(ctx);

  dbuf_free(&cur);
  JS_FreeValue(ctx, lines);
fail:
  for(i = 0; i < 2; i++)
    if(own[i])
      JS_FreeCString(ctx, own[i]);
  if(text)
    JS_FreeCString(ctx, text);
  return ret;
}

<<<<<<< HEAD
=======
/* cutting one logical line into rows: sgrAfter, wrapCells, rewrapRows.
 * rule: one plain SGR sequence is ESC [ digits and semicolons m, a reset
 * is ESC [ m or ESC [ 0 m, every other escape is kept and not tracked. */

#ifdef QUICKJS_NG
#define cells_strict_eq(ctx, a, b) JS_IsStrictEqual(ctx, a, b)
#else
#define cells_strict_eq(ctx, a, b) JS_StrictEq(ctx, a, b)
#endif

/* the escape sequence p..p+a is a plain SGR: added to sgr, a reset
 * empties it. anything else is left alone. never throws. */
static void
cells_sgr(DynBuf* sgr, const uint8_t* p, size_t a) {
  size_t i;

  if(a < 3 || p[1] != '[' || p[a - 1] != 'm')
    return;

  for(i = 2; i < a - 1; i++)
    if(!((p[i] >= '0' && p[i] <= '9') || p[i] == ';'))
      return;

  if(a == 3 || (a == 4 && p[2] == '0'))
    sgr->size = 0;
  else
    cell_put(sgr, p, a);
}

/* sgr as it is after the text p..p+n, from what sgr holds. never throws. */
static void
cells_sgrafter(DynBuf* sgr, const uint8_t* p, size_t n) {
  const uint8_t* end = p + n;

  while(p < end) {
    size_t a = *p == 0x1b ? cell_ansi(p, end - p) : 0;

    if(a)
      cells_sgr(sgr, p, a);

    p += a ? a : 1;
  }
}

/* a width argument for wrapCells: NaN never breaks, below 1 is 1. */
static int
cells_wrapwidth(JSContext* ctx, int64_t* out, JSValueConst v) {
  double d;

  if(JS_ToFloat64(ctx, &d, v))
    return -1;

  *out = d != d || d > 1e15 ? (int64_t)1e15 : d < 1 ? 1 : (int64_t)d;
  return 0;
}

/* closes the open style on cur, pushes it as the string at index *count
 * of arr and empties cur. returns 0, or -1 with an exception pending. */
static int
cells_pushrow(JSContext* ctx, DynBuf* cur, const DynBuf* sgr, JSValueConst arr, uint32_t* count) {
  JSValue s;

  if(sgr->size)
    dbuf_putstr(cur, "\x1b[0m");

  if(cur->error) {
    JS_ThrowOutOfMemory(ctx);
    return -1;
  }

  s = JS_NewStringLen(ctx, cur->size ? (const char*)cur->buf : "", cur->size);
  cur->size = 0;

  if(JS_IsException(s) || JS_SetPropertyUint32(ctx, arr, (*count)++, s) < 0)
    return -1;

  return 0;
}

/* the line p..p+n as rows of at most w cells, pushed to arr from index
 * *count on. returns the number of rows, or -1 with an exception pending.
 * a C0 control is dropped, a wide cell never splits, a break closes the
 * open style and the next row opens it again. */
static int64_t
cells_wrapline(JSContext* ctx, const uint8_t* p, size_t n, int64_t w, JSValueConst arr, uint32_t* count) {
  const uint8_t* end = p + n;
  uint32_t first = *count;
  int64_t col = 0;
  DynBuf sgr, cur;

  dbuf_init_ctx(ctx, &sgr);
  dbuf_init_ctx(ctx, &cur);

  while(p < end) {
    const uint8_t* q = p;
    size_t a = *p == 0x1b ? cell_ansi(p, end - p) : 0;
    uint32_t cp;
    int cw;

    if(a) {
      cell_put(&cur, p, a);
      cells_sgr(&sgr, p, a);
      p += a;
      continue;
    }

    cp = cell_next(&q, end);
    cw = cell_width(cp);

    if(cw == 0 && cp < 0x20) {
      p = q;
      continue;
    }

    if(col + cw > w) {
      if(cells_pushrow(ctx, &cur, &sgr, arr, count))
        goto fail;

      cell_put(&cur, sgr.buf, sgr.size);
      col = 0;
    }

    cell_put(&cur, p, q - p);
    col += cw;
    p = q;
  }

  if(cells_pushrow(ctx, &cur, &sgr, arr, count))
    goto fail;

  dbuf_free(&cur);
  dbuf_free(&sgr);
  return *count - first;

fail:
  dbuf_free(&cur);
  dbuf_free(&sgr);
  return -1;
}

/**
 * sgrAfter(text, sgr): the SGR sequences in effect after text.
 *
 *   sgrAfter('\x1b[1m\x1b[31mab')           -> '\x1b[1m\x1b[31m'
 *   sgrAfter('\x1b[1mab\x1b[0m')            -> ''
 *   sgrAfter('ab\x1b[32m', '\x1b[1m')       -> '\x1b[1m\x1b[32m'
 *
 *   string  text  any value, converted with String()
 *   string  sgr   what is in effect before text, default ''
 *
 *   returns string
 *
 * a reset (ESC [ m or ESC [ 0 m) empties it, other escapes are skipped
 * and not kept. same result as the pure JS sgrAfter in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("sgrAfter", 2, ...).
 */
static JSValue
js_textcode_sgrafter(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const char *s, *init = 0;
  size_t n, in = 0;
  DynBuf db;
  JSValue ret;

  if(!(s = JS_ToCStringLen(ctx, &n, argc > 0 ? argv[0] : JS_UNDEFINED)))
    return JS_EXCEPTION;

  if(argc > 1 && !JS_IsUndefined(argv[1]) && !(init = JS_ToCStringLen(ctx, &in, argv[1]))) {
    JS_FreeCString(ctx, s);
    return JS_EXCEPTION;
  }

  dbuf_init_ctx(ctx, &db);
  cell_put(&db, init, in);
  cells_sgrafter(&db, (const uint8_t*)s, n);

  ret = db.error ? JS_ThrowOutOfMemory(ctx) : JS_NewStringLen(ctx, db.size ? (const char*)db.buf : "", db.size);

  dbuf_free(&db);
  if(init)
    JS_FreeCString(ctx, init);
  JS_FreeCString(ctx, s);
  return ret;
}

/**
 * wrapCells(text, width): one line cut into rows of at most width
 * cells, at the exact cell and not at a space.
 *
 *   wrapCells('abcde', 2)               -> ['ab', 'cd', 'e']
 *   wrapCells('\x1b[31mabc', 2)
 *     -> ['\x1b[31mab\x1b[0m', '\x1b[31mc\x1b[0m']
 *
 *   string  text   any value, converted with String(), no newline handling
 *   number  width  cells, below 1 is 1, NaN never breaks
 *
 *   returns string[]  at least one row, '' gives ['']
 *
 * a wide character takes 2 cells and is never split, a C0 control is
 * dropped, other zero width characters stay. a color open at a break is
 * closed with ESC [ 0 m at the row end and opened again on the next row,
 * the last row is closed too. all escapes are kept. a lone surrogate
 * comes back as U+FFFD. same result as the pure JS wrapCells in
 * lib/terminal.js. wired in as JS_CFUNC_DEF("wrapCells", 2, ...).
 */
static JSValue
js_textcode_wrapcells(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  const char* s;
  size_t n;
  int64_t width;
  uint32_t count = 0;
  JSValue ret;

  if(cells_wrapwidth(ctx, &width, argc > 1 ? argv[1] : JS_UNDEFINED))
    return JS_EXCEPTION;

  if(!(s = JS_ToCStringLen(ctx, &n, argc > 0 ? argv[0] : JS_UNDEFINED)))
    return JS_EXCEPTION;

  ret = JS_NewArray(ctx);

  if(JS_IsException(ret) || cells_wrapline(ctx, (const uint8_t*)s, n, width, ret, &count) < 0) {
    JS_FreeValue(ctx, ret);
    ret = JS_EXCEPTION;
  }

  JS_FreeCString(ctx, s);
  return ret;
}

/* the row p..p+rn joined to text, the logical line so far. a reset that
 * closed the last row and the style the row starts with are dropped. */
static void
cells_join(DynBuf* text, DynBuf* open, const uint8_t* p, size_t rn) {
  size_t base = text->size >= 4 && !memcmp(text->buf + text->size - 4, "\x1b[0m", 4) ? text->size - 4 : text->size;

  open->size = 0;
  cells_sgrafter(open, text->buf, base);

  if(open->size && rn >= open->size && !memcmp(p, open->buf, open->size)) {
    text->size = base;
    p += open->size, rn -= open->size;
  }

  cell_put(text, p, rn);
}

/* element i of arr as a truth value. returns -1 with an exception pending. */
static int
cells_truthy(JSContext* ctx, JSValueConst arr, uint32_t i) {
  JSValue v = JS_GetPropertyUint32(ctx, arr, i);
  int r = JS_IsException(v) ? -1 : JS_ToBool(ctx, v);

  JS_FreeValue(ctx, v);
  return r;
}

/* rows i..j of the history joined and cut again, the four output arrays
 * filled from index *count on. returns 0, or -1 with an exception pending. */
static int
cells_rewrapgroup(JSContext* ctx, JSValueConst in[4], JSValueConst out[4], uint32_t i, uint32_t j, int64_t width, uint32_t* count, DynBuf* text, DynBuf* open) {
  uint32_t k, first = *count;
  int64_t parts;
  JSValue kind, own;
  int ret = -1;

  text->size = 0;

  for(k = i; k <= j; k++) {
    JSValue row = JS_GetPropertyUint32(ctx, in[0], k);
    const char* s;
    size_t rn;

    if(JS_IsException(row))
      return -1;

    s = JS_ToCStringLen(ctx, &rn, row);
    JS_FreeValue(ctx, row);

    if(!s)
      return -1;

    if(k == i)
      cell_put(text, s, rn);
    else
      cells_join(text, open, (const uint8_t*)s, rn);

    JS_FreeCString(ctx, s);
  }

  if(text->error) {
    JS_ThrowOutOfMemory(ctx);
    return -1;
  }

  if((parts = cells_wrapline(ctx, text->buf, text->size, width, out[0], count)) < 0)
    return -1;

  kind = JS_GetPropertyUint32(ctx, in[2], i);
  own = JS_GetPropertyUint32(ctx, in[3], i);

  if(JS_IsException(kind) || JS_IsException(own))
    goto end;

  for(k = 0; k < parts; k++)
    if(JS_SetPropertyUint32(ctx, out[1], first + k, JS_NewBool(ctx, k + 1 < parts)) < 0 || JS_SetPropertyUint32(ctx, out[2], first + k, JS_DupValue(ctx, kind)) < 0 ||
       JS_SetPropertyUint32(ctx, out[3], first + k, JS_DupValue(ctx, own)) < 0)
      goto end;

  ret = 0;
end:
  JS_FreeValue(ctx, kind);
  JS_FreeValue(ctx, own);
  return ret;
}

/**
 * rewrapRows(history, width): a history of screen rows wrapped again
 * at another width.
 *
 *   rewrapRows({ rows, soft, kinds, owner }, 80)
 *     -> { rows, soft, kinds, owner }
 *
 *   Object  history  four array likes of one length, one entry per row:
 *                    rows   the row text
 *                    soft   true when the row ended in a soft wrap
 *                    kinds  opaque tag, compared with ===
 *                    owner  opaque tag, a truthy one marks a row to keep
 *   number  width    cells, as for wrapCells
 *
 *   returns Object   the same four arrays at the new width
 *
 * rows that run on (soft, same kind, no owner) are joined into one line,
 * the closing reset and the style the next row opens are dropped, and the
 * line is cut with wrapCells. soft is true on every row of a cut line but
 * the last. a row with an owner is copied as it is, with soft false.
 * kinds and owner values are carried over and not interpreted.
 * throws TypeError when an array is missing. same result as the pure JS
 * rewrapRows in lib/terminal.js.
 * wired in as JS_CFUNC_DEF("rewrapRows", 2, ...).
 */
static JSValue
js_textcode_rewraprows(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  static const char* const names[4] = {"rows", "soft", "kinds", "owner"};
  JSValue in[4], out[4], ret = JS_EXCEPTION;
  uint32_t i, j, n = 0, len = 0, count = 0;
  int64_t width;
  DynBuf text, open;
  int k;

  for(k = 0; k < 4; k++)
    in[k] = out[k] = JS_UNDEFINED;

  if(argc < 1 || !JS_IsObject(argv[0]))
    return JS_ThrowTypeError(ctx, "history is not an object");

  if(cells_wrapwidth(ctx, &width, argc > 1 ? argv[1] : JS_UNDEFINED))
    return JS_EXCEPTION;

  dbuf_init_ctx(ctx, &text);
  dbuf_init_ctx(ctx, &open);

  for(k = 0; k < 4; k++) {
    in[k] = JS_GetPropertyStr(ctx, argv[0], names[k]);

    if(JS_IsException(in[k]))
      goto fail;

    if(!JS_IsObject(in[k])) {
      JS_ThrowTypeError(ctx, "history.%s is not an array", names[k]);
      goto fail;
    }

    if(JS_IsException(out[k] = JS_NewArray(ctx)))
      goto fail;
  }

  {
    JSValue l = JS_GetPropertyStr(ctx, in[0], "length");
    int bad = JS_ToUint32(ctx, &len, l);

    JS_FreeValue(ctx, l);

    if(bad)
      goto fail;
  }

  for(i = 0; i < len; i = j + 1) {
    int own = cells_truthy(ctx, in[3], i);

    if(own < 0)
      goto fail;

    j = i;

    if(own) {
      JSValue v[3];
      int bad = 0;

      v[0] = JS_GetPropertyUint32(ctx, in[0], i);
      v[1] = JS_GetPropertyUint32(ctx, in[2], i);
      v[2] = JS_GetPropertyUint32(ctx, in[3], i);

      /* refcount: Set takes the reference it is given, also when it fails */
      for(k = 0; k < 3; k++)
        if(JS_IsException(v[k]))
          bad = 1;

      if(bad) {
        for(k = 0; k < 3; k++)
          JS_FreeValue(ctx, v[k]);
        goto fail;
      }

      bad = JS_SetPropertyUint32(ctx, out[0], n, v[0]) < 0;
      bad |= JS_SetPropertyUint32(ctx, out[1], n, JS_FALSE) < 0;
      bad |= JS_SetPropertyUint32(ctx, out[2], n, v[1]) < 0;
      bad |= JS_SetPropertyUint32(ctx, out[3], n, v[2]) < 0;

      if(bad)
        goto fail;

      n++;
      continue;
    }

    {
      JSValue kind = JS_GetPropertyUint32(ctx, in[2], i);

      if(JS_IsException(kind))
        goto fail;

      while(j + 1 < len) {
        JSValue next;
        int soft = cells_truthy(ctx, in[1], j), same, o;

        if(soft < 0 || !soft) {
          if(soft < 0) {
            JS_FreeValue(ctx, kind);
            goto fail;
          }
          break;
        }

        next = JS_GetPropertyUint32(ctx, in[2], j + 1);

        if(JS_IsException(next)) {
          JS_FreeValue(ctx, kind);
          goto fail;
        }

        same = cells_strict_eq(ctx, next, kind);
        JS_FreeValue(ctx, next);

        if(!same)
          break;

        if((o = cells_truthy(ctx, in[3], j + 1)) != 0) {
          if(o < 0) {
            JS_FreeValue(ctx, kind);
            goto fail;
          }
          break;
        }

        j++;
      }

      JS_FreeValue(ctx, kind);
    }

    count = n;

    if(cells_rewrapgroup(ctx, in, out, i, j, width, &count, &text, &open))
      goto fail;

    n = count;
  }

  ret = JS_NewObject(ctx);

  for(k = 0; k < 4 && !JS_IsException(ret); k++) {
    /* refcount: Set takes the reference also when it fails */
    int bad = JS_SetPropertyStr(ctx, ret, names[k], out[k]) < 0;

    out[k] = JS_UNDEFINED;

    if(bad) {
      JS_FreeValue(ctx, ret);
      ret = JS_EXCEPTION;
    }
  }

fail:
  for(k = 0; k < 4; k++) {
    JS_FreeValue(ctx, in[k]);
    JS_FreeValue(ctx, out[k]);
  }

  dbuf_free(&text);
  dbuf_free(&open);
  return ret;
}

>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
/* module exports besides the two classes, one line per name:
 *   isAscii      7-bit ASCII check, buffer.isAscii()
 *   isUtf8       UTF-8 validity check, buffer.isUtf8()
 *   utf8Offsets  UTF-16 indices to UTF-8 byte offsets
 *   encode       a string as utf-16le or latin1 bytes
 *   decode       latin1 or ascii bytes as a string
 *   stringWidth  terminal cells of a string, escape sequences count 0
 *   stripAnsi    a string without its escape sequences
 *   truncate     a string cut to a number of cells
 *   truncateLines  truncate() of each element of an array
 *   fitTable     a table of rows from make(bar) cut to a width
 *   wrap         a string broken into lines of a number of cells
<<<<<<< HEAD
=======
 *   sgrAfter     the SGR sequences in effect after a text
 *   wrapCells    one line cut into rows at the exact cell
 *   rewrapRows   a history of screen rows wrapped again at a new width
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
 *   layoutInput  rows an edited text takes and where its cursor is
 *   prevCluster  index of the character boundary before a position
 *   nextCluster  index of the character boundary after a position
 */
static const JSCFunctionListEntry js_textcode_funcs[] = {
    JS_CFUNC_MAGIC_DEF("isAscii", 1, js_textcode_is, TEXTCODE_IS_ASCII),
    JS_CFUNC_MAGIC_DEF("isUtf8", 1, js_textcode_is, TEXTCODE_IS_UTF8),
    JS_CFUNC_DEF("utf8Offsets", 2, js_textcode_utf8offsets),
    JS_CFUNC_DEF("encode", 2, js_textcode_encode),
    JS_CFUNC_DEF("decode", 2, js_textcode_decode),
    JS_CFUNC_DEF("stringWidth", 1, js_textcode_stringwidth),
    JS_CFUNC_DEF("stripAnsi", 1, js_textcode_stripansi),
    JS_CFUNC_DEF("truncate", 3, js_textcode_truncate),
    JS_CFUNC_DEF("truncateLines", 3, js_textcode_truncatelines),
    JS_CFUNC_DEF("fitTable", 4, js_textcode_fittable),
    JS_CFUNC_DEF("wrap", 2, js_textcode_wrap),
<<<<<<< HEAD
=======
    JS_CFUNC_DEF("sgrAfter", 2, js_textcode_sgrafter),
    JS_CFUNC_DEF("wrapCells", 2, js_textcode_wrapcells),
    JS_CFUNC_DEF("rewrapRows", 2, js_textcode_rewraprows),
>>>>>>> 6f2e15fb920539aa2db1c0e04aee113e2fc0dc1c
    JS_CFUNC_DEF("layoutInput", 4, js_textcode_layoutinput),
    JS_CFUNC_MAGIC_DEF("prevCluster", 2, js_textcode_cluster, 0),
    JS_CFUNC_MAGIC_DEF("nextCluster", 2, js_textcode_cluster, 1),
};

int
js_code_init(JSContext* ctx, JSModuleDef* m) {
  JS_NewClassID(JS_GetRuntime(ctx), &js_decoder_class_id);
  JS_NewClass(JS_GetRuntime(ctx), js_decoder_class_id, &js_decoder_class);

  textdecoder_ctor = JS_NewCFunction2(ctx, js_decoder_constructor, "TextDecoder", 1, JS_CFUNC_constructor, 0);
  textdecoder_proto = JS_NewObject(ctx);

  JS_SetPropertyFunctionList(ctx, textdecoder_proto, js_decoder_methods, countof(js_decoder_methods));
  JS_SetClassProto(ctx, js_decoder_class_id, textdecoder_proto);

  JS_SetConstructor(ctx, textdecoder_ctor, textdecoder_proto);

  JS_NewClassID(JS_GetRuntime(ctx), &js_encoder_class_id);
  JS_NewClass(JS_GetRuntime(ctx), js_encoder_class_id, &js_encoder_class);

  textencoder_ctor = JS_NewCFunction2(ctx, js_encoder_constructor, "TextEncoder", 1, JS_CFUNC_constructor, 0);
  textencoder_proto = JS_NewObject(ctx);

  JS_SetPropertyFunctionList(ctx, textencoder_proto, js_encoder_methods, countof(js_encoder_methods));
  JS_SetClassProto(ctx, js_encoder_class_id, textencoder_proto);

  JS_SetConstructor(ctx, textencoder_ctor, textencoder_proto);

  if(m) {
    JS_SetModuleExport(ctx, m, "TextDecoder", textdecoder_ctor);
    JS_SetModuleExport(ctx, m, "TextEncoder", textencoder_ctor);
    JS_SetModuleExportList(ctx, m, js_textcode_funcs, countof(js_textcode_funcs));
  }

  return 0;
}

#ifdef JS_SHARED_LIBRARY
#define JS_INIT_MODULE js_init_module
#else
#define JS_INIT_MODULE js_init_module_textcode
#endif

VISIBLE JSModuleDef*
JS_INIT_MODULE(JSContext* ctx, const char* module_name) {
  JSModuleDef* m;

  if((m = JS_NewCModule(ctx, module_name, js_code_init))) {
    JS_AddModuleExport(ctx, m, "TextDecoder");
    JS_AddModuleExport(ctx, m, "TextEncoder");
    JS_AddModuleExportList(ctx, m, js_textcode_funcs, countof(js_textcode_funcs));
  }

  return m;
}

/**
 * @}
 */
