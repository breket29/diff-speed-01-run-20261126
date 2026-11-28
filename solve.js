// Fast drop-in for makefun-diff 1.0.0: run({ old, new }) returns make.fun's own
// patch of the two texts, as one JSON string, byte-identical to makefun-diff's
// answer for every input. Own implementation, written from scratch.
//
// How it works: lines are cut after every '\n' (a '\r' stays part of its line;
// a last line with no '\n' is a line too) and interned to integer ids, so line
// equality is one integer compare. The common prefix and suffix are trimmed,
// then Myers's greedy search runs on the middle with Int32Array V rows (no
// object allocation in the hot loop), keeping on each diagonal the path
// reaching furthest into the old text, and on a tie keeping the deletion's
// path. The full V history is kept so the script is rebuilt exactly by
// walking the search backwards. The patch is then formatted the same way
// makefun-diff formats it: hunks of up to 3 kept lines around each change
// run, runs at most 6 kept lines apart sharing a hunk, deletions before
// insertions, '%' after a line that ends its text with no newline.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** A text's lines as integer ids, interned through one shared map. */
function internLines(text, map, pool) {
  const ids = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < text.length) {
        const line = text.slice(start);
        let id = map.get(line);
        if (id === undefined) {
          id = pool.length;
          map.set(line, id);
          pool.push(line);
        }
        ids.push(id);
      }
      break;
    }
    const line = text.slice(start, nl + 1);
    let id = map.get(line);
    if (id === undefined) {
      id = pool.length;
      map.set(line, id);
      pool.push(line);
    }
    ids.push(id);
    start = nl + 1;
  }
  return Int32Array.from(ids);
}

/**
 * The edit script of A into B as runs [{ k, c }] in forward order, where
 * k is KEEP, DEL or INS. A and B are the (already trimmed) middles.
 * Myers's greedy search: for d edits and each diagonal k, the furthest point
 * is one old line past the (d-1)-point on k-1 (a deletion) or one new line
 * past the (d-1)-point on k+1 (an insertion), whichever reaches further into
 * the old text, the deletion when both reach the same point; no move past
 * either text's end; every run of lines equal in both is followed as far as
 * it goes. The first path to reach both ends is the script.
 */
function myersRuns(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0) return m === 0 ? [] : [{ k: INS, c: m }];
  if (m === 0) return [{ k: DEL, c: n }];

  // Vs[d] is the furthest old-lines-consumed x per diagonal k of d edits,
  // stored at index k + d; -1 where d edits reach no point on that diagonal.
  const Vs = [];
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  const v0 = new Int32Array(1);
  v0[0] = x;
  Vs.push(v0);
  if (x === n && x === m) return [{ k: KEEP, c: n }];

  let D = -1;
  let K = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    const V = new Int32Array(2 * d + 1);
    V.fill(-1);
    const Vp = Vs[d - 1];
    const off = d - 1;
    for (let k = -d; k <= d; k += 2) {
      const xDown = k > -d ? Vp[(k - 1) + off] : -1;
      const xUp = k < d ? Vp[(k + 1) + off] : -1;
      const canDel = xDown >= 0 && xDown < n;
      const canIns = xUp >= 0 && xUp - k <= m;
      let nx;
      if (canDel && (!canIns || xDown + 1 >= xUp)) nx = xDown + 1;
      else if (canIns) nx = xUp;
      else continue;
      let y = nx - k;
      while (nx < n && y < m && A[nx] === B[y]) {
        nx++;
        y++;
      }
      V[k + d] = nx;
      if (nx === n && y === m) {
        D = d;
        K = k;
        break outer;
      }
    }
    Vs.push(V);
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');

  // Walk the search backwards from (n, m): at each level recompute the
  // forward choice from Vs[d-1] (deletion iff its resulting x reaches at
  // least as far as the insertion's), take the snake before it as keeps.
  const rev = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = rev[rev.length - 1];
    if (last !== undefined && last.k === kind) last.c += count;
    else rev.push({ k: kind, c: count });
  };
  let cx = n;
  let cy = m;
  let ck = K;
  for (let d = D; d >= 1; d--) {
    const Vp = Vs[d - 1];
    const off = d - 1;
    const xDown = ck > -d ? Vp[(ck - 1) + off] : -1;
    const xUp = ck < d ? Vp[(ck + 1) + off] : -1;
    const canDel = xDown >= 0 && xDown < n;
    const canIns = xUp >= 0 && xUp - ck <= m;
    let x0;
    let y0;
    let kind;
    if (canDel && (!canIns || xDown + 1 >= xUp)) {
      x0 = xDown + 1;
      y0 = x0 - ck;
      kind = DEL;
    } else {
      x0 = xUp;
      y0 = x0 - ck;
      kind = INS;
    }
    if (cx > x0) push(KEEP, cx - x0);
    push(kind, 1);
    if (kind === DEL) {
      cx = x0 - 1;
      cy = y0;
      ck = ck - 1;
    } else {
      cx = x0;
      cy = y0 - 1;
      ck = ck + 1;
    }
  }
  if (cx > 0) push(KEEP, cx);
  rev.reverse();
  return rev;
}

/** A line as the patch writes it: op, the line, and '%' on a line of its own when it had no newline. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new, as one JSON string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const pool = [];
  const A = internLines(input.old, map, pool);
  const B = internLines(input.new, map, pool);
  const n = A.length;
  const m = B.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const pn = n < m ? n : m;
  while (prefix < pn && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ k: KEEP, c: prefix });
  const mid = myersRuns(A.subarray(prefix, n - suffix), B.subarray(prefix, m - suffix));
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push({ k: KEEP, c: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.k === KEEP) {
      o += r.c;
      p += r.c;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.k === DEL) {
      c.dels += r.c;
      o += r.c;
      deleted += r.c;
    } else {
      c.ins += r.c;
      p += r.c;
      inserted += r.c;
    }
  }

  // The hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - 3 > 0 ? first.o - 3 : 0;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (last.o + last.dels) < 3 ? n - (last.o + last.dels) : 3;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', pool[A[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', pool[A[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', pool[B[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', pool[A[at]]));
  }
  return out.join('');
}
