/* a lookup from a string index of source to its position, 1-based.
 *
 *   lineTable('ab\ncd')(4)   // { line: 2, column: 2, lineStart: 3 } */
export function lineTable(source) {
  const starts = [0];

  for(let i = source.indexOf('\n'); i != -1; i = source.indexOf('\n', i + 1)) starts.push(i + 1);

  return idx => {
    let lo = 0,
      hi = starts.length - 1;

    while(lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if(starts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }

    return { line: lo + 1, column: idx - starts[lo] + 1, lineStart: starts[lo] };
  };
}
