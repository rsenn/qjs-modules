#ifndef TOKEN_H
#define TOKEN_H

#include <quickjs-compat.h>
#include "lexer.h"

/**
 * \defgroup token token: Token object for the lexer
 * @{
 */
typedef struct Token {
  int ref_count;
  uint8_t* lexeme;
  int32_t id;
  uint32_t byte_length /*, char_length*/;
  Location* loc;
  uint64_t seq;
  void* opaque;
  BOOL owned; /* lexeme is a private copy, freed with the token */
} Token;

Token* token_new(JSContext*);
Token* token_create(int, void*, size_t, JSContext*);
void token_release(Token*, JSRuntime*);
void token_free(Token*, JSRuntime*);
void token_set_lexeme(Token*, void*, size_t);

static inline int64_t
token_char_length(Token* tok) {
  return tok->lexeme ? utf8_strlen(tok->lexeme, tok->byte_length) : -1;
}

/**
 * @}
 */

#endif /* defined(TOKEN_H) */
