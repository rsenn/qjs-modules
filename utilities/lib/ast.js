/* utilities/lib/ast.js: walking a meriyah AST and asking what names a piece of code binds, reads and writes */

export function walkAst(node, visit, parent = null, key = null) {
  if(!node || typeof node !== "object") return;
  if(Array.isArray(node)) {
    for(const n of node) walkAst(n, visit, parent, key);
    return;
  }
  if(typeof node.type === "string") visit(node, parent, key);
  for(const k of Object.keys(node)) {
    if(["start", "end", "range", "loc", "type"].includes(k)) continue;
    walkAst(node[k], visit, node, k);
  }
}

export function collectPatternNames(pat, out = new Set()) {
  walkAst(pat, n => {
    if(n.type === "Identifier") out.add(n.name);
  });
  return out;
}

export function collectIdentifierUsage(rootNode) {
  const refs = new Set();
  const writes = new Set();
  function walk(node, parent, key) {
    if(!node || typeof node !== "object") return;
    if(Array.isArray(node)) {
      for(const i of node) walk(i, parent, key);
      return;
    }
    if(node.type === "Identifier") {
      if(isReferencePosition(node, parent, key)) {
        refs.add(node.name);
        if(isWritePosition(node, parent, key)) writes.add(node.name);
      }
      return;
    }
    for(const k of Object.keys(node)) {
      if(["start", "end", "range", "loc", "type"].includes(k)) continue;
      walk(node[k], node, k);
    }
  }
  walk(rootNode, null, null);
  return { refs, writes };
}

export function collectLocals(fnNode) {
  const locals = new Set();
  if(fnNode.id?.name) locals.add(fnNode.id.name);
  for(const p of fnNode.params || []) collectPatternNames(p, locals);

  walkAst(fnNode.body, v => {
    switch (v.type) {
      case "VariableDeclarator":
        collectPatternNames(v.id, locals);
        break;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if(v.id?.name) locals.add(v.id.name);
        for(const p of v.params || []) collectPatternNames(p, locals);
        break;
      case "ClassDeclaration":
      case "ClassExpression":
        if(v.id?.name) locals.add(v.id.name);
        break;
      case "CatchClause":
        if(v.param) collectPatternNames(v.param, locals);
        break;
    }
  });
  return locals;
}

export function isReferencePosition(node, parent, key) {
  if(!parent) return true;
  if((parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && key === "property" && !parent.computed) return false;
  if((parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") && key === "key" && !parent.computed) return false;
  if(parent.type === "LabeledStatement" && key === "label") return false;
  if((parent.type === "BreakStatement" || parent.type === "ContinueStatement") && key === "label") return false;
  if(parent.type === "VariableDeclarator" && key === "id") return false;
  if((parent.type === "FunctionDeclaration" || parent.type === "FunctionExpression" || parent.type === "ClassDeclaration" || parent.type === "ClassExpression") && key === "id") return false;
  if((parent.type === "FunctionDeclaration" || parent.type === "FunctionExpression" || parent.type === "ArrowFunctionExpression") && key === "params") return false;
  if(parent.type === "CatchClause" && key === "param") return false;
  if(["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier", "ImportDeclaration"].includes(parent.type)) return false;
  return true;
}

export function isWritePosition(node, parent, key) {
  if(!parent) return false;
  if(parent.type === "AssignmentExpression" && key === "left") return true;
  if(parent.type === "UpdateExpression" && key === "argument") return true;
  if(parent.type === "ForInStatement" && key === "left") return true;
  if(parent.type === "ForOfStatement" && key === "left") return true;
  return false;
}

export function getTopLevelBoundNames(node) {
  const bound = new Set();
  if(!node) return bound;
  switch (node.type) {
    case "VariableDeclaration":
      for(const d of node.declarations) collectPatternNames(d.id, bound);
      break;
    case "FunctionDeclaration":
    case "ClassDeclaration":
      if(node.id?.name) bound.add(node.id.name);
      break;
    case "ImportDeclaration":
      for(const s of node.specifiers) if(s.local?.name) bound.add(s.local.name);
      break;
  }
  return bound;
}

/* names that are not worth tracking as dependencies: JS and host globals */
export const GLOBALS = new Set([
  "console",
  "process",
  "globalThis",
  "global",
  "Math",
  "JSON",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "Promise",
  "Set",
  "Map",
  "WeakSet",
  "WeakMap",
  "WeakRef",
  "FinalizationRegistry",
  "Buffer",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "queueMicrotask",
  "structuredClone",
  "require",
  "module",
  "exports",
  "__dirname",
  "__filename",
  "undefined",
  "NaN",
  "Infinity",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURI",
  "decodeURI",
  "encodeURIComponent",
  "decodeURIComponent",
  "escape",
  "unescape",
  "eval",
  "Function",
  "Reflect",
  "Proxy",
  "Intl",
  "Bun",
  "Deno",
  "window",
  "document",
  "navigator",
  "fetch",
  "Request",
  "Response",
  "Headers",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "AbortController",
  "AbortSignal",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "Blob",
  "File",
  "FormData",
  "atob",
  "btoa",
  "crypto",
  "performance",
  "arguments",
  "this",
  "super",
  "util",
  "fs",
  "deep",
  "std",
]);
