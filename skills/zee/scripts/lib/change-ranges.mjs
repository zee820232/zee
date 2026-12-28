// 用两边各出现一次、顺序一致的行作锚点。锚点间再收掉相同的头尾。
// 重复块没有可靠锚点时宁可多给一段，不把可疑差异标成未变。
function anchors(a, b) {
  function unique(lines) {
    const positions = new Map();
    lines.forEach((s, i) => positions.set(s, positions.has(s) ? -1 : i));
    return positions;
  }
  const old = unique(a), now = unique(b), tails = [];
  for (const [s, i] of old) {
    const j = now.get(s);
    if (i < 0 || j === undefined || j < 0) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (tails[m].j < j) lo = m + 1;
      else hi = m;
    }
    tails[lo] = { i, j, prev: tails[lo - 1] };
  }
  const sorted = [[a.length, b.length]];
  for (let p = tails.at(-1); p; p = p.prev) sorted.push([p.i, p.j]);
  return sorted.reverse();
}

export function changeRanges(a, b, context) {
  const ranges = [];
  let x = 0, y = 0, deleted = 0;
  for (const [i, j] of anchors(a, b)) {
    let endX = i, endY = j;
    while (x < endX && y < endY && a[x] === b[y]) { x++; y++; }
    while (x < endX && y < endY && a[endX - 1] === b[endY - 1]) { endX--; endY--; }
    if (x < endX || y < endY) {
      if (y === endY) deleted += endX - x;
      // 纯删除也标出当前稿内最接近的可读位置，不复述旧行。
      const start = Math.max(1, Math.min(y + 1, b.length) - context);
      const end = Math.min(b.length, Math.max(y + 1, endY) + context);
      const last = ranges.at(-1);
      if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
      else if (start <= end) ranges.push({ start, end });
    }
    x = i + 1;
    y = j + 1;
  }
  return { ranges, deleted };
}
