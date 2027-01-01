/* utilities/lib/words.js: splitting identifiers and file names into comparable words */

const STOPWORDS = new Set([
  "get",
  "set",
  "run",
  "do",
  "make",
  "new",
  "is",
  "has",
  "to",
  "from",
  "of",
  "the",
  "and",
  "for",
  "with",
  "into",
  "out",
  "on",
  "in",
  "by",
  "js",
  "id",
  "data",
  "value",
  "node",
  "item",
  "items",
  "list",
  "map",
  "obj",
  "object",
  "array",
  "str",
  "fn",
  "func",
]);

export function tokenize(str) {
  if(!str) return [];
  return str
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOPWORDS.has(w));
}

export function toKebab(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
}
