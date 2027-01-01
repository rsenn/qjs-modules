/* utilities/lib/lib-index.js: what the files of a lib/ tree export and import */

import fs from "fs";
import path from "path";
import { parse } from "./parse.js";
import { walkAst } from "./ast.js";
import { tokenize } from "./words.js";

export function walkJs(dir, out = []) {
  if(!fs.existsSync(dir)) return out;
  for(const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if(e.isDirectory()) walkJs(p, out);
    else if(e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

/* names, exported names, import specs, banner comment and the identifiers of one file */
export function extractExportsAndImports(libFile) {
  let libAst;
  let banner = "";
  try {
    const text = fs.readFileSync(libFile, "utf8");
    banner = text.match(/^\s*(\/\*[\s\S]*?\*\/|(?:\/\/.*\n)+)/)?.[1] ?? "";
    libAst = parse(text, {
      sourceType: "module",
      module: true,
      next: true,
      ranges: true,
    });
  } catch {
    return { names: [], exported: [], imports: [], banner, idents: new Set() };
  }

  const names = new Set();
  const exported = new Set();
  const imports = new Set();
  const idents = new Set(); /* identifiers and regex words used anywhere in the file */
  walkAst(libAst.body, n => {
    if(!n || typeof n !== "object") return;
    if(n.type === "Identifier" && n.name.length >= 4) idents.add(n.name);
    if(n.type === "Literal" && n.regex?.pattern) for(const t of tokenize(n.regex.pattern)) if(t.length >= 4) idents.add(`re:${t}`);
    if(n.type === "ImportDeclaration" && n.source?.value) imports.add(n.source.value);
    if(n.type === "CallExpression" && n.callee?.name === "require" && typeof n.arguments?.[0]?.value === "string") imports.add(n.arguments[0].value);
    if(n.type === "ExportNamedDeclaration" && n.declaration) {
      const d = n.declaration;
      if(d.id?.name) (names.add(d.id.name), exported.add(d.id.name));
      for(const dec of d.declarations || []) if(dec.id?.type === "Identifier") (names.add(dec.id.name), exported.add(dec.id.name));
    }
    if(n.type === "ExportDefaultDeclaration" && n.declaration?.id?.name) (names.add(n.declaration.id.name), exported.add(n.declaration.id.name));
    /* CommonJS: module.exports = { a, b } and exports.a = ... */
    if(n.type === "ExpressionStatement" && n.expression?.type === "AssignmentExpression") {
      const left = n.expression.left,
        right = n.expression.right;
      if(left?.object?.name === "module" && left.property?.name === "exports") {
        if(right?.type === "ObjectExpression")
          for(const p of right.properties)
            if(p.key?.name) (names.add(p.key.name), exported.add(p.key.name));
      } else if(left?.object?.name === "exports" && left.property?.name) (names.add(left.property.name), exported.add(left.property.name));
    }
    if(n.type === "FunctionDeclaration" && n.id?.name) names.add(n.id.name);
  });
  return { names: [...names], exported: [...exported], imports: [...imports], banner, idents };
}
