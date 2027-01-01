import path from 'path';

export function isSectionDividerComment(lineText) {
  const trimmed = lineText.trim();
  // Ignore pure divider bars like // ----- or // ===== or // --- Section ---
  return /^\/\/\s*[-=]{3,}/.test(trimmed);
}

// Moved from move-function.js
export function makeExportedDeclaration(code) {
  if(/^\s*export\s/.test(code)) return code;
  const out = code.trimEnd();
  if(/^\s*(?:async\s+)?(?:function|class)\b/.test(out)) return "export " + out;
  const semi = out.endsWith(";") ? out : out + ";";
  if(/^\s*(const|let|var)\b/.test(semi)) return "export " + semi;
  return semi;
}

// Moved from move-function.js
export function toRelativeImport(fromFile, toFile) {
  let rel = path.relative(path.dirname(fromFile), toFile);
  rel = rel.replace(/\\/g, "/");
  if(!rel.startsWith(".")) rel = "./" + rel;
  return rel;
}

/**
 * Resolve an import specifier to an absolute path relative to the importing file.
 */
export function resolveImportPath(fromFile, spec) {
  if(!spec || !spec.startsWith(".")) return null;
  return path.resolve(path.dirname(fromFile), spec);
}

// Moved from move-function.js
export function extractLeadingComment(text, nodeStart) {
  // Find start of the line where nodeStart resides
  const lineStart = text.lastIndexOf("\n", nodeStart - 1) + 1;
  const indentPrefix = text.slice(lineStart, nodeStart);
  if(indentPrefix.trim().length > 0) {
    // Another token precedes nodeStart on the same line
    return { start: nodeStart, text: "", hasComment: false };
  }

  let cursor = lineStart;
  let commentStart = lineStart;
  let foundAny = false;

  while(cursor > 0) {
    const prevLineEnd = cursor - 1; // points to '\n'
    const prevLineStart = text.lastIndexOf("\n", prevLineEnd - 1) + 1;
    const rawLine = text.slice(prevLineStart, prevLineEnd);
    const trimmed = rawLine.trim();

    if(trimmed === "") {
      break;
    }

    if(trimmed.startsWith("//")) {
      if(isSectionDividerComment(trimmed)) break;
      commentStart = prevLineStart;
      cursor = prevLineStart;
      foundAny = true;
      continue;
    }

    if(trimmed.endsWith("*/")) {
      const openIdx = text.lastIndexOf("/*", prevLineEnd);
      if(openIdx < 0) break;
      const openLineStart = text.lastIndexOf("\n", openIdx - 1) + 1;
      const beforeOpen = text.slice(openLineStart, openIdx);
      if(beforeOpen.trim().length > 0) break;
      commentStart = openLineStart;
      cursor = openLineStart;
      foundAny = true;
      // Only attach one block comment directly above the declaration
      break;
    }

    break;
  }

  if(!foundAny) {
    return { start: nodeStart, text: "", hasComment: false };
  }

  const rawBlock = text.slice(commentStart, lineStart);
  // Dedent common leading whitespace so nested function comments align cleanly at module level
  const rawLines = rawBlock.split("\n");
  const nonEmpty = rawLines.filter(l => l.trim().length > 0);
  const minIndent = nonEmpty.reduce((min, l) => {
    const m = l.match(/^[ \t]*/)[0].length;
    return Math.min(min, m);
  }, Infinity);
  const dedented = Number.isFinite(minIndent) && minIndent > 0 ? rawLines.map(l => l.slice(Math.min(minIndent, l.length))).join("\n") : rawBlock;

  return {
    start: commentStart,
    text: dedented.trimEnd(),
    hasComment: dedented.trim().length > 0,
  };
}
