/**
 * The host's diagram canvas: `kanna.canvas(element, { nodes, edges })`.
 *
 * Asked for a diagram, models drew a column of full-width cards with a
 * paragraph in each, the shape a document takes, because laying nodes out in
 * two dimensions and routing edges between them is a lot of code to write by
 * hand. Here the host does that part. The model lists the nodes and the
 * edges; the host sizes the nodes to their labels, lays them out in levels
 * (branches side by side, a back edge or a skip round the side), routes the
 * edges with arrowheads and label pills, and puts it all on a pannable,
 * zoomable surface that opens fitted to its frame. It pans, so a diagram has
 * no narrow layout of its own to restack into.
 *
 * Plain JavaScript in a string, like the controls script, because it runs in
 * the visualization's own document: saved into every new one, and added at
 * load to older ones (`VISUALIZATION_CONTROLS_SCRIPT` carries it). No backtick
 * or `${` inside: the source is a template literal.
 */

/**
 * The layout, pure: a spec and a text measure in, boxes, edge paths and
 * bounds out. Its own constant so the tests run the very text that ships.
 *
 * Levels follow edges. An edge back to an earlier level is found by a depth
 * first walk and routed round the side; `constraint: false` keeps an edge
 * from pushing its target a level down (a return path, a link between
 * siblings), as in Graphviz. A dotted edge to a note keeps the note beside
 * what it annotates. With `x` and `y` on every node the model has placed
 * them itself, and only the edges are routed.
 */
export const VISUALIZATION_CANVAS_LAYOUT = String.raw`const canvasLayout = (spec, measure) => {
  const right = spec.direction === 'right';
  const wrap = (text, max, size, weight) => {
    const lines = [];
    for (const part of String(text).split('\n')) {
      let line = '';
      for (const word of part.split(' ')) {
        const next = line ? line + ' ' + word : word;
        if (line && measure(next, size, weight) > max) { lines.push(line); line = word; } else line = next;
      }
      lines.push(line);
    }
    return lines;
  };
  const nodes = [], byId = new Map();
  for (const raw of Array.isArray(spec.nodes) ? spec.nodes : []) {
    if (!raw || raw.id == null || byId.has(String(raw.id))) continue;
    const shape = raw.shape === 'diamond' || raw.shape === 'note' ? raw.shape : 'box';
    const label = String(raw.label == null ? raw.id : raw.label), sub = raw.sub == null ? '' : String(raw.sub);
    let lines, w, h;
    if (shape === 'note') {
      lines = wrap(label, 200, 13, 400);
      w = Math.ceil(Math.max(...lines.map(line => measure(line, 13, 400))) + 24); h = lines.length * 17 + 14;
    } else if (shape === 'diamond') {
      lines = label.includes('\n') || measure(label, 14, 600) <= 96 ? label.split('\n') : wrap(label, Math.max(64, measure(label, 14, 600) / 2 + 12), 14, 600);
      w = Math.ceil(Math.max(112, Math.max(...lines.map(line => measure(line, 14, 600))) * 2 + 20)); h = lines.length > 1 ? 72 : 56;
    } else {
      lines = label.split('\n');
      const widest = Math.max(...lines.map(line => measure(line, 14, 600)));
      w = Math.ceil(Math.max(88, widest + 32, sub ? measure(sub, 12, 400) + 24 : 0)); h = 40 + (lines.length - 1) * 18 + (sub ? 16 : 0);
    }
    const node = { id: String(raw.id), label, lines, sub, detail: raw.detail == null ? '' : String(raw.detail), kind: raw.kind == null ? '' : String(raw.kind), shape, w, h, x: Number(raw.x), y: Number(raw.y) };
    nodes.push(node); byId.set(node.id, node);
  }
  // What the layout leaves out, it says, in the page's console: the agent
  // that wrote the spec is the one reading it.
  const warn = message => { if (typeof console !== 'undefined' && console.warn) console.warn('kanna.canvas: ' + message); };
  const edges = [];
  for (const raw of Array.isArray(spec.edges) ? spec.edges : []) {
    if (!raw) continue;
    const from = byId.get(String(raw.from)), to = byId.get(String(raw.to));
    if (!from || !to) { warn('edge ' + raw.from + ' -> ' + raw.to + ' skipped: no node with id ' + (from ? raw.to : raw.from)); continue; }
    if (from === to) continue;
    const style = raw.style === 'dashed' || raw.style === 'dotted' ? raw.style : 'solid';
    const note = style === 'dotted' && (from.shape === 'note' || to.shape === 'note');
    const via = Array.isArray(raw.via) ? raw.via.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map(p => [p[0], p[1]]) : [];
    edges.push({ from, to, label: raw.label == null ? '' : String(raw.label), style, note, arrow: !note, constraint: raw.constraint !== false && !note, via });
  }

  // Corner points where an orthogonal path turns, kept orthogonal: between
  // two points not in line, a corner goes in, turning the way the leg before
  // it did not.
  const orthogonal = (points, vertical) => {
    const out = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const a = out[out.length - 1], b = points[i];
      if (Math.abs(a[0] - b[0]) > 0.5 && Math.abs(a[1] - b[1]) > 0.5) { out.push(vertical ? [a[0], b[1]] : [b[0], a[1]]); }
      const c = out[out.length - 1];
      vertical = Math.abs(c[0] - b[0]) <= 0.5 ? true : Math.abs(c[1] - b[1]) <= 0.5 ? false : vertical;
      out.push(b);
    }
    return out.filter((p, i) => i === 0 || Math.abs(p[0] - out[i - 1][0]) > 0.5 || Math.abs(p[1] - out[i - 1][1]) > 0.5);
  };
  // Where a side of a node is: its middle, which on a diamond is a corner.
  const side = (n, s) => s === 'top' ? [n.x + n.w / 2, n.y] : s === 'bottom' ? [n.x + n.w / 2, n.y + n.h] : s === 'left' ? [n.x, n.y + n.h / 2] : [n.x + n.w, n.y + n.h / 2];
  const facing = (n, p) => {
    const dx = p[0] - (n.x + n.w / 2), dy = p[1] - (n.y + n.h / 2);
    return Math.abs(dy) * n.w >= Math.abs(dx) * n.h ? (dy > 0 ? 'bottom' : 'top') : (dx > 0 ? 'right' : 'left');
  };
  const viaPath = e => {
    const first = e.via[0], last = e.via[e.via.length - 1];
    const out = facing(e.from, first), into = facing(e.to, last);
    return orthogonal([side(e.from, out), ...e.via, side(e.to, into)], out === 'top' || out === 'bottom');
  };

  // Placed by hand only when every node is: some with x and y and some
  // without have no sensible meeting point, so the host lays them all out.
  const manual = nodes.length > 0 && nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y));
  const unplaced = nodes.filter(n => !Number.isFinite(n.x) || !Number.isFinite(n.y));
  if (!manual && unplaced.length < nodes.length) warn('x and y ignored: ' + unplaced.map(n => n.id).join(', ') + ' have none, so every node is laid out automatically');
  // Edges between nodes already placed: side to facing side, one bend.
  const straight = () => {
    for (const e of edges) {
      if (e.via.length) { e.points = viaPath(e); continue; }
      const a = e.from, b = e.to;
      const dx = b.x + b.w / 2 - (a.x + a.w / 2), dy = b.y + b.h / 2 - (a.y + a.h / 2);
      if (Math.abs(dy) >= Math.abs(dx)) {
        const p = side(a, dy > 0 ? 'bottom' : 'top'), q = side(b, dy > 0 ? 'top' : 'bottom'), mid = (p[1] + q[1]) / 2;
        e.points = Math.abs(p[0] - q[0]) < 1 ? [p, [p[0], q[1]]] : [p, [p[0], mid], [q[0], mid], q];
      } else {
        const p = side(a, dx > 0 ? 'right' : 'left'), q = side(b, dx > 0 ? 'left' : 'right'), mid = (p[0] + q[0]) / 2;
        e.points = Math.abs(p[1] - q[1]) < 1 ? [p, [q[0], p[1]]] : [p, [mid, p[1]], [mid, q[1]], q];
      }
    }
  };
  const layered = () => {
    // Levels, in the abstract: m runs along the flow, c across it. Mapped to
    // x and y at the end, so one layout serves down and right.
    const ms = n => right ? n.w : n.h, cs = n => right ? n.h : n.w;
    const out = new Map(nodes.map(n => [n, []])), into = new Map(nodes.map(n => [n, []]));
    for (const e of edges) if (e.constraint) { out.get(e.from).push(e); into.get(e.to).push(e); }
    // Back edges: a depth-first walk from the sources, in the order given.
    const seen = new Map();
    const visit = n => {
      seen.set(n, 1);
      for (const e of out.get(n)) { const s = seen.get(e.to); if (s === 1) e.back = true; else if (!s) visit(e.to); }
      seen.set(n, 2);
    };
    for (const n of nodes) if (!into.get(n).length && !seen.get(n)) visit(n);
    for (const n of nodes) if (!seen.get(n)) visit(n);
    const forward = edges.filter(e => e.constraint && !e.back);
    const hasPred = new Set(forward.map(e => e.to));
    // A node reached only by a loose edge sits level with where it comes
    // from, unless that would chase its own tail: in parent -> ... -> outbox
    // -loose-> follower -loose-> parent, pulling parent level with follower
    // pushed the whole chain a level down, which pulled follower down, and
    // round again, until levels went empty and the layout came out NaN. A
    // pull is kept only if its target cannot already reach its source.
    const pulls = [];
    const reaches = (from, goal) => {
      const stack = [from], been = new Set([from]);
      while (stack.length) {
        const n = stack.pop();
        if (n === goal) return true;
        for (const e of forward) if (e.from === n && !been.has(e.to)) { been.add(e.to); stack.push(e.to); }
        for (const e of pulls) if (e.from === n && !been.has(e.to)) { been.add(e.to); stack.push(e.to); }
      }
      return false;
    };
    for (const e of edges) if (!e.constraint && !e.note && !hasPred.has(e.to) && !reaches(e.to, e.from)) pulls.push(e);
    const rank = new Map(nodes.map(n => [n, 0]));
    for (let i = 0; i <= nodes.length; i++) {
      let changed = false;
      for (const e of forward) if (rank.get(e.to) < rank.get(e.from) + 1) { rank.set(e.to, rank.get(e.from) + 1); changed = true; }
      for (const e of pulls) if (rank.get(e.to) < rank.get(e.from)) { rank.set(e.to, rank.get(e.from)); changed = true; }
      if (!changed) break;
    }
    // A note sits on the level of what it annotates, after the rest.
    for (const e of edges) if (e.note) { const [note, other] = e.from.shape === 'note' ? [e.from, e.to] : [e.to, e.from]; rank.set(note, rank.get(other)); note.noteOf = other; }
    // Levels numbered without gaps: an empty level has no thickness, and its
    // -Infinity made every position after it NaN.
    const used = [...new Set(rank.values())].sort((a, b) => a - b);
    for (const n of nodes) rank.set(n, used.indexOf(rank.get(n)));
    const levels = [];
    for (const n of nodes) (levels[rank.get(n)] = levels[rank.get(n)] || []).push(n);
    for (let r = 0; r < levels.length; r++) levels[r] = (levels[r] || []).sort((a, b) => (a.shape === 'note') - (b.shape === 'note'));
    // Only neighbours one level away pull: a long edge would bend the spine toward its far end.
    const preds = n => forward.filter(e => e.to === n && rank.get(e.from) === rank.get(n) - 1).map(e => e.from);
    const succs = n => forward.filter(e => e.from === n && rank.get(e.to) === rank.get(n) + 1).map(e => e.to);
    // Two nodes on one level joined by a labelled edge keep room for the label between them.
    const between = (a, b) => edges.reduce((room, e) => e.label && ((e.from === a && e.to === b) || (e.from === b && e.to === a)) ? Math.max(room, measure(e.label, 13, 400) + 36) : room, 0);
    const order = new Map();
    const index = () => levels.forEach(level => level.forEach((n, i) => order.set(n, (i + 0.5) / level.length)));
    index();
    for (let pass = 0; pass < 4; pass++) {
      const down = pass % 2 === 0;
      const range = down ? levels.map((_, r) => r).slice(1) : levels.map((_, r) => r).reverse().slice(1);
      for (const r of range) {
        const key = new Map(levels[r].map(n => {
          const near = (down ? preds(n) : succs(n));
          return [n, n.shape === 'note' ? 2 : near.length ? near.reduce((t, m) => t + order.get(m), 0) / near.length : order.get(n)];
        }));
        levels[r].sort((a, b) => key.get(a) - key.get(b));
        index();
      }
    }
    // Across: each level packed, then pulled toward what it joins, both ways.
    const CG = 40, center = new Map();
    for (const level of levels) {
      let at = 0;
      level.forEach((n, i) => { at += i ? Math.max(CG, right ? 0 : between(level[i - 1], n)) : 0; center.set(n, at + cs(n) / 2); at += cs(n); });
      for (const n of level) center.set(n, center.get(n) - at / 2);
    }
    for (let pass = 0; pass < 6; pass++) {
      const down = pass % 2 === 0;
      const range = down ? levels.map((_, r) => r).slice(1) : levels.map((_, r) => r).reverse().slice(1);
      for (const r of range) {
        const level = levels[r];
        const want = level.map(n => {
          if (n.noteOf) return center.get(n.noteOf) + cs(n.noteOf) / 2 + CG + cs(n) / 2;
          const near = down ? preds(n) : succs(n);
          return near.length ? near.reduce((t, m) => t + center.get(m), 0) / near.length : center.get(n);
        });
        const got = [];
        level.forEach((n, i) => { got[i] = i === 0 ? want[i] : Math.max(want[i], got[i - 1] + (cs(level[i - 1]) + cs(n)) / 2 + Math.max(CG, right ? 0 : between(level[i - 1], n))); });
        const shift = level.reduce((t, n, i) => t + want[i] - got[i], 0) / level.length;
        level.forEach((n, i) => center.set(n, got[i] + shift));
      }
    }
    // Along: each level as thick as its thickest node, with room between
    // levels for what is written on the edges that cross the gap.
    const thick = levels.map(level => Math.max(...level.map(ms)));
    const gap = levels.map((_, r) => {
      if (r === levels.length - 1) return 0;
      let room = 56;
      for (const e of edges) if (e.label && !e.back && rank.get(e.from) === r && rank.get(e.to) > r) room = Math.max(room, right ? measure(e.label, 13, 400) + 40 : 64);
      return room;
    });
    const start = [];
    levels.forEach((_, r) => { start[r] = r === 0 ? 0 : start[r - 1] + thick[r - 1] + gap[r - 1]; });
    const box = new Map();
    for (const n of nodes) {
      const r = rank.get(n), c = center.get(n), m = start[r] + (thick[r] - ms(n)) / 2;
      box.set(n, { c0: c - cs(n) / 2, c1: c + cs(n) / 2, m0: m, m1: m + ms(n), c, mm: m + ms(n) / 2 });
    }
    // Ports in the abstract frame: [c, m].
    const spread = (n, list, key) => {
      const sorted = list.slice().sort((a, b) => key(a) - key(b));
      const b = box.get(n), step = sorted.length > 1 ? Math.min(24, (b.c1 - b.c0) * 0.6 / (sorted.length - 1)) : 0;
      return new Map(sorted.map((e, i) => [e, n.shape === 'diamond' ? b.c : b.c + (i - (sorted.length - 1) / 2) * step]));
    };
    const lanes = { '-1': 0, '1': 0 };
    const lane = (from, to, dir) => {
      const lo = Math.min(rank.get(from), rank.get(to)), hi = Math.max(rank.get(from), rank.get(to));
      const span = nodes.filter(n => rank.get(n) >= lo && rank.get(n) <= hi).map(n => box.get(n));
      const edge = dir < 0 ? Math.min(...span.map(b => b.c0)) : Math.max(...span.map(b => b.c1));
      return edge + dir * (28 + 14 * lanes[dir]++);
    };
    const sidePort = (n, dir) => { const b = box.get(n); return [dir < 0 ? b.c0 : b.c1, b.mm]; };
    const round = (e, dir) => { const c = lane(e.from, e.to, dir), p = sidePort(e.from, dir), q = sidePort(e.to, dir); return [p, [c, p[1]], [c, q[1]], q]; };
    // An edge that skips a level goes round the side, on the side its target
    // is, and takes no port on the top or bottom. Dropped straight, it ran
    // past the skipped level's nodes and crossed their edges.
    const downward = forward.concat(edges.filter(e => !e.constraint && !e.note && rank.get(e.to) > rank.get(e.from)));
    for (const e of downward) e.side = rank.get(e.to) - rank.get(e.from) > 1;
    const ported = downward.filter(e => !e.side);
    const exits = new Map(), entries = new Map();
    for (const n of nodes) {
      exits.set(n, spread(n, ported.filter(e => e.from === n), e => center.get(e.to)));
      entries.set(n, spread(n, ported.filter(e => e.to === n), e => center.get(e.from)));
    }
    for (const e of edges) {
      const a = box.get(e.from), b = box.get(e.to), ra = rank.get(e.from), rb = rank.get(e.to);
      if (e.note) {
        const dir = b.c > a.c ? 1 : -1;
        e.abstract = [[dir > 0 ? a.c1 : a.c0, a.mm], [dir > 0 ? b.c0 : b.c1, a.mm]];
      } else if (e.back || (!e.constraint && rb < ra)) {
        e.abstract = round(e, -1);
      } else if (rb === ra) {
        const level = levels[ra], i = level.indexOf(e.from), j = level.indexOf(e.to);
        if (Math.abs(i - j) === 1) {
          const dir = j > i ? 1 : -1, p = [dir > 0 ? a.c1 : a.c0, a.mm], q = [dir > 0 ? b.c0 : b.c1, b.mm];
          e.abstract = Math.abs(p[1] - q[1]) < 1 ? [p, q] : [p, [(p[0] + q[0]) / 2, p[1]], [(p[0] + q[0]) / 2, q[1]], q];
        } else {
          const m = start[ra] + thick[ra] + 18;
          e.abstract = [[a.c, a.m1], [a.c, m], [b.c, m], [b.c, b.m1]];
        }
      } else if (e.side) {
        e.abstract = round(e, b.c >= a.c ? 1 : -1);
      } else {
        const pc = exits.get(e.from).get(e), qc = entries.get(e.to).get(e), q = [qc, b.m0];
        if (e.from.shape === 'diamond' && Math.abs(b.c - a.c) > 4) {
          const p = [b.c < a.c ? a.c0 : a.c1, a.mm];
          e.abstract = [p, [qc, p[1]], q];
        } else {
          // Bent early, so the long last leg holds the label.
          const p = [pc, a.m1], mid = a.m1 + Math.min(20, gap[ra] / 2);
          e.abstract = Math.abs(pc - qc) < 1 ? [p, q] : [p, [pc, mid], [qc, mid], q];
        }
      }
    }
    for (const n of nodes) {
      const b = box.get(n);
      if (right) { n.x = b.m0; n.y = b.c0; } else { n.x = b.c0; n.y = b.m0; }
    }
    for (const e of edges) e.points = e.via.length ? viaPath(e) : e.abstract.map(([c, m]) => right ? [m, c] : [c, m]);
  };
  const finite = () => nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)) &&
    edges.every(e => e.points.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1])));
  let placed = false;
  try { if (manual) straight(); else layered(); placed = finite(); } catch (error) { warn('layout failed (' + (error && error.message) + '), drawn as a grid'); }
  // A layout that fails, or yields a position that is not a number, must
  // not leave every node piled at the origin: each gets a cell of its own in
  // a grid, in the order given, with the edges drawn between them.
  if (!placed) {
    for (const e of edges) e.via = [];
    const columns = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
    const cw = Math.max(0, ...nodes.map(n => n.w)) + 64, ch = Math.max(0, ...nodes.map(n => n.h)) + 64;
    nodes.forEach((n, i) => { n.x = (i % columns) * cw + (cw - 64 - n.w) / 2; n.y = Math.floor(i / columns) * ch; });
    straight();
  }

  // A label sits on the first leg long enough to hold it, else the longest.
  for (const e of edges) {
    if (!e.label) continue;
    // Measured if it can be, else estimated: a label is never what keeps a diagram from drawing.
    let width = NaN;
    try { width = measure(e.label, 13, 400); } catch {}
    e.labelW = Math.ceil((Number.isFinite(width) ? width : e.label.length * 7) + 12);
    let best = null, longest = null;
    for (let i = 1; i < e.points.length; i++) {
      const a = e.points[i - 1], b = e.points[i], length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const need = Math.abs(a[1] - b[1]) < 0.5 ? e.labelW + 16 : 36;
      if (!longest || length > longest.length) longest = { a, b, length };
      if (!best && length >= need) best = { a, b, length };
    }
    const leg = best || longest;
    e.labelAt = [(leg.a[0] + leg.b[0]) / 2, (leg.a[1] + leg.b[1]) / 2];
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const take = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  for (const n of nodes) { take(n.x, n.y); take(n.x + n.w, n.y + n.h); }
  for (const e of edges) {
    for (const p of e.points) take(p[0], p[1]);
    if (e.labelAt) { take(e.labelAt[0] - e.labelW / 2, e.labelAt[1] - 11); take(e.labelAt[0] + e.labelW / 2, e.labelAt[1] + 11); }
  }
  if (!nodes.length) { x0 = y0 = 0; x1 = y1 = 1; }
  const pad = 24;
  return {
    nodes: nodes.map(n => ({ id: n.id, label: n.label, lines: n.lines, sub: n.sub, detail: n.detail, kind: n.kind, shape: n.shape, x: n.x, y: n.y, w: n.w, h: n.h })),
    edges: edges.map(e => ({ from: e.from.id, to: e.to.id, label: e.label, style: e.style, arrow: e.arrow, points: e.points, labelAt: e.labelAt, labelW: e.labelW })),
    bounds: { x: x0 - pad, y: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad },
  };
};
// How tall the viewport is. Inline, as tall as the diagram fitted to the
// column's width, within 200 to 600px; one too wide to read fitted opens at
// 90%, and gets the room for that. In the full view (room is the height left
// from the canvas's top to the frame's bottom, less a margin) it takes all of
// that, at least 320px: the pane is the canvas's to fill, and at the inline
// height it sat fitted small over an empty pane.
const canvasHeight = (bounds, width, inset, room) => {
  if (Number.isFinite(room)) return Math.round(Math.max(320, room));
  const k = Math.min(1, (width - inset) / bounds.w);
  return Math.round(Math.max(200, Math.min(600, k >= 0.62 ? bounds.h * k : Math.min(480, bounds.h * 0.9))));
};`

/**
 * What the canvas looks like, added once by the script to the document it
 * runs in, so a document saved before the canvas existed needs no stylesheet
 * of its own for it.
 */
const CANVAS_CSS = [
  ".kanna-canvas{position:relative;display:block}",
  ".kanna-canvas .kc-legend{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;margin:0 0 10px;font-size:13px;color:var(--muted-foreground)}",
  ".kanna-canvas .kc-legend span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}",
  ".kanna-canvas .kc-sw{width:12px;height:12px;border-radius:3px;border:1.25px solid var(--c);background:color-mix(in srgb,var(--c) 14%,var(--background))}",
  ".kanna-canvas .kc-ln{width:22px;height:0;border-top:1.5px solid var(--muted-foreground)}",
  ".kanna-canvas .kc-ln.dashed{border-top-style:dashed}.kanna-canvas .kc-ln.dotted{border-top-style:dotted}",
  // Vertical drags on a phone scroll the chat; a sideways one, or two fingers, move the canvas.
  ".kanna-canvas .kc-view{position:relative;overflow:hidden;border:1px solid var(--border);border-radius:10px;touch-action:pan-y;cursor:grab;outline:none;user-select:none;-webkit-user-select:none}",
  ".kanna-canvas .kc-view:focus-visible{outline:2px solid var(--viz-blue);outline-offset:2px}",
  ".kanna-canvas .kc-view.drag{cursor:grabbing}",
  ".kanna-canvas svg{display:block;max-width:none;overflow:visible}",
  ".kanna-canvas .kc-svg{width:100%;height:100%}",
  ".kanna-canvas .kc-dot{fill:var(--muted-foreground);opacity:.3}",
  ".kanna-canvas .kc-n{cursor:pointer;outline:none}",
  ".kanna-canvas .kc-n .kc-s{fill:color-mix(in srgb,var(--c) 12%,var(--background));stroke:var(--c);stroke-width:1.25}",
  ".kanna-canvas .kc-n.note .kc-s{fill:transparent;stroke-dasharray:4 3}",
  ".kanna-canvas .kc-n:hover .kc-s,.kanna-canvas .kc-n.on .kc-s,.kanna-canvas .kc-n:focus-visible .kc-s{stroke-width:2.25}",
  ".kanna-canvas .kc-t{font-size:14px;font-weight:600;fill:var(--foreground)}",
  ".kanna-canvas .kc-sub{font-size:12px;fill:var(--muted-foreground)}",
  ".kanna-canvas .kc-n.note text{font-size:13px;font-weight:400;fill:var(--muted-foreground)}",
  ".kanna-canvas .kc-e{fill:none;stroke:var(--muted-foreground);stroke-width:1.25}",
  ".kanna-canvas .kc-e.dashed{stroke-dasharray:5 4}.kanna-canvas .kc-e.dotted{stroke-dasharray:1 3.5;stroke-linecap:round;stroke-width:1.5}",
  ".kanna-canvas .kc-ah{fill:var(--muted-foreground)}",
  ".kanna-canvas .kc-lp rect{fill:var(--background)}.kanna-canvas .kc-lp text{font-size:13px;fill:var(--muted-foreground)}",
  ".kanna-canvas .kc-ctl{position:absolute;left:8px;bottom:8px;display:flex;flex-direction:column;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--surface)}",
  ".kanna-canvas .kc-ctl button{width:32px;height:32px;display:grid;place-items:center;padding:0;border:0;background:transparent;color:var(--foreground);font-size:18px;line-height:1}",
  ".kanna-canvas .kc-ctl button+button{border-top:1px solid var(--border)}",
  ".kanna-canvas .kc-ctl button:hover{background:color-mix(in srgb,var(--foreground) 7%,transparent)}",
  ".kanna-canvas .kc-ctl svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6}",
  ".kanna-canvas .kc-zoom{position:absolute;left:48px;bottom:8px;padding:0 6px;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--muted-foreground);font-size:12px;line-height:20px}",
  ".kanna-canvas .kc-mini{position:absolute;right:8px;bottom:8px;overflow:hidden;border:1px solid var(--border);border-radius:6px;background:var(--surface);cursor:pointer}",
  ".kanna-canvas .kc-mini .kc-mv{fill:color-mix(in srgb,var(--foreground) 6%,transparent);stroke:var(--foreground);stroke-width:1}",
  ".kanna-canvas .kc-mini .kc-mn{fill:color-mix(in srgb,var(--c) 45%,transparent)}",
  ".kanna-canvas .kc-hint{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:6px 12px;border-radius:8px;background:var(--foreground);color:var(--background);font-size:13px;white-space:nowrap;pointer-events:none;opacity:0;transition:opacity .15s ease-out}",
  ".kanna-canvas .kc-hint.show{opacity:.88}",
  ".kanna-canvas .kanna-tooltip b{display:block;margin-bottom:2px}",
  "@media (prefers-reduced-motion:reduce){.kanna-canvas .kc-hint{transition:none}}",
].join("")

/**
 * `kanna.canvas(element, spec)`: the layout above, drawn and made to move.
 *
 * The viewport's height is the host's (`canvasHeight`): inline, from the
 * diagram's shape and the column's width; in the full view, the rest of the
 * pane. It opens fitted, or, where fitting would shrink text past reading,
 * at 90% on the diagram's start with a minimap to show where the rest is.
 * Drag pans; a pinch, or a wheel with Ctrl or ⌘ (a trackpad pinch is one),
 * zooms. A plain wheel is the chat's: it scrolls on past, and a hint says
 * how to zoom. A node shows its detail in the host's popover on hover, tap
 * and focus.
 *
 * `window.kanna` is shared with the saved bootstrap, which assigns
 * `window.kanna = { download }` after this runs. A setter folds what is
 * assigned into the one object, so both survive in either order.
 */
export const VISUALIZATION_CANVAS_SCRIPT = `(() => {
  if (window.__kannaCanvas) return;
  window.__kannaCanvas = true;
  ${VISUALIZATION_CANVAS_LAYOUT}
  const api = window.kanna && typeof window.kanna === 'object' ? window.kanna : {};
  try { Object.defineProperty(window, 'kanna', { configurable: true, get: () => api, set: value => { if (value && typeof value === 'object') Object.assign(api, value); } }); } catch { window.kanna = api; }
  const NS = 'http://www.w3.org/2000/svg';
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let styled = false;
  const style = () => {
    if (styled) return;
    styled = true;
    const sheet = document.createElement('style');
    sheet.textContent = ${JSON.stringify(CANVAS_CSS)};
    (document.head || document.documentElement).appendChild(sheet);
  };
  const ctx = document.createElement('canvas').getContext('2d');
  const color = value => typeof value === 'string' && value.startsWith('--') ? 'var(' + value + ')' : (value || 'var(--muted-foreground)');
  const pathD = (pts, r) => {
    let d = 'M' + pts[0][0] + ',' + pts[0][1];
    for (let i = 1; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      const a = Math.min(r, Math.hypot(x1 - x0, y1 - y0) / 2), b = Math.min(r, Math.hypot(x2 - x1, y2 - y1) / 2);
      const ux = Math.sign(x1 - x0), uy = Math.sign(y1 - y0), vx = Math.sign(x2 - x1), vy = Math.sign(y2 - y1);
      d += ' L' + (x1 - ux * a) + ',' + (y1 - uy * a) + ' Q' + x1 + ',' + y1 + ' ' + (x1 + vx * b) + ',' + (y1 + vy * b);
    }
    const l = pts[pts.length - 1];
    return d + ' L' + l[0] + ',' + l[1];
  };
  let count = 0;

  api.canvas = (element, spec) => {
    if (!(element instanceof Element)) throw new TypeError('kanna.canvas needs an element');
    style();
    spec = spec || {};
    const id = 'kc' + (++count);
    const kinds = spec.kinds && typeof spec.kinds === 'object' ? spec.kinds : {};
    element.classList.add('kanna-canvas');
    const legend = Object.entries(kinds).map(([key, kind]) => '<span style="--c:' + esc(color(kind && kind.color)) + '"><i class="kc-sw"></i>' + esc(kind && kind.label || key) + '</span>')
      .concat(Object.entries(spec.lines && typeof spec.lines === 'object' ? spec.lines : {}).map(([key, label]) => '<span><i class="kc-ln ' + esc(key) + '"></i>' + esc(label) + '</span>'));
    element.innerHTML = (legend.length ? '<div class="kc-legend">' + legend.join('') + '</div>' : '') +
      '<div class="kc-view" tabindex="0" role="group" aria-roledescription="canvas" aria-label="' + esc(spec.label || 'Diagram') + '. Drag to pan; arrow keys pan, plus and minus zoom, 0 fits.">' +
      '<svg class="kc-svg"><defs><marker id="' + id + 'a" viewBox="0 0 10 10" refX="9.5" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path class="kc-ah" d="M0,1 L10,5 L0,9 z"/></marker>' +
      '<pattern id="' + id + 'd" width="20" height="20" patternUnits="userSpaceOnUse"><circle class="kc-dot" cx="1" cy="1" r="1"/></pattern></defs>' +
      '<rect width="100%" height="100%" fill="url(#' + id + 'd)"/><g class="kc-world"></g></svg>' +
      '<div class="kc-ctl"><button type="button" data-z="in" aria-label="Zoom in">+</button><button type="button" data-z="out" aria-label="Zoom out">−</button>' +
      '<button type="button" data-z="fit" aria-label="Fit to view"><svg viewBox="0 0 16 16"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg></button></div>' +
      '<div class="kc-zoom"></div><svg class="kc-mini" style="display:none"></svg><div class="kc-hint">Hold ⌘ or Ctrl and scroll to zoom</div></div>' +
      '<div class="kanna-tooltip" hidden></div>';
    const view = element.querySelector('.kc-view'), svg = view.querySelector('.kc-svg'), world = svg.querySelector('.kc-world'), dots = svg.querySelector('pattern');
    const zoomLabel = view.querySelector('.kc-zoom'), mini = view.querySelector('.kc-mini'), hint = view.querySelector('.kc-hint'), tip = element.querySelector('.kanna-tooltip');
    const s = { tx: 0, ty: 0, k: 1, moved: false, layout: null, width: 0 };

    const measure = (text, size, weight) => { ctx.font = weight + ' ' + size + 'px ' + getComputedStyle(element).fontFamily; return ctx.measureText(text).width; };
    const draw = () => {
      const L = s.layout = canvasLayout(spec, measure);
      const fill = n => 'style="--c:' + esc(n.shape === 'note' ? 'var(--muted-foreground)' : color(kinds[n.kind] && kinds[n.kind].color)) + '"';
      let out = '';
      for (const e of L.edges) {
        out += '<path class="kc-e ' + e.style + '" d="' + pathD(e.points, 8) + '"' + (e.arrow ? ' marker-end="url(#' + id + 'a)"' : '') + '/>';
      }
      for (const e of L.edges) {
        if (!e.label) continue;
        const [x, y] = e.labelAt;
        out += '<g class="kc-lp"><rect x="' + (x - e.labelW / 2) + '" y="' + (y - 10) + '" width="' + e.labelW + '" height="20" rx="5"/><text x="' + x + '" y="' + (y + 4.5) + '" text-anchor="middle">' + esc(e.label) + '</text></g>';
      }
      for (const n of L.nodes) {
        let inner;
        if (n.shape === 'diamond') {
          inner = '<path class="kc-s" stroke-linejoin="round" d="M' + n.w / 2 + ',0 L' + n.w + ',' + n.h / 2 + ' L' + n.w / 2 + ',' + n.h + ' L0,' + n.h / 2 + ' Z"/>' +
            n.lines.map((line, i) => '<text class="kc-t" x="' + n.w / 2 + '" y="' + (n.h / 2 + 5 + (i - (n.lines.length - 1) / 2) * 17) + '" text-anchor="middle">' + esc(line) + '</text>').join('');
        } else if (n.shape === 'note') {
          inner = '<rect class="kc-s" width="' + n.w + '" height="' + n.h + '" rx="6"/>' + n.lines.map((line, i) => '<text x="12" y="' + (19 + i * 17) + '">' + esc(line) + '</text>').join('');
        } else {
          const top = n.h / 2 + 5 - ((n.lines.length - 1) * 18 + (n.sub ? 16 : 0)) / 2;
          inner = '<rect class="kc-s" width="' + n.w + '" height="' + n.h + '" rx="6"/>' +
            n.lines.map((line, i) => '<text class="kc-t" x="' + n.w / 2 + '" y="' + (top + i * 18) + '" text-anchor="middle">' + esc(line) + '</text>').join('') +
            (n.sub ? '<text class="kc-sub" x="' + n.w / 2 + '" y="' + (top + (n.lines.length - 1) * 18 + 16) + '" text-anchor="middle">' + esc(n.sub) + '</text>' : '');
        }
        const name = n.label.replace(/\\n/g, ' ') + (n.sub ? ', ' + n.sub : '') + (n.detail ? '. ' + n.detail.replace(/<[^>]+>/g, '') : '');
        out += '<g class="kc-n' + (n.shape === 'note' ? ' note' : '') + '" ' + fill(n) + ' data-id="' + esc(n.id) + '" tabindex="0" role="button" aria-label="' + esc(name) + '" transform="translate(' + n.x + ',' + n.y + ')">' + inner + '</g>';
      }
      world.innerHTML = out;
    };

    const vw = () => view.clientWidth, vh = () => view.clientHeight;
    // Fitted clear of the zoom buttons down the left edge.
    const INSET = 40;
    const fitK = () => { const b = s.layout.bounds; return Math.min(1, (vw() - INSET) / b.w, vh() / b.h); };
    const clamp = () => {
      const b = s.layout.bounds, m = 60;
      s.k = Math.max(0.3, Math.min(2.5, s.k));
      s.tx = Math.max(m - (b.x + b.w) * s.k, Math.min(vw() - m - b.x * s.k, s.tx));
      s.ty = Math.max(m - (b.y + b.h) * s.k, Math.min(vh() - m - b.y * s.k, s.ty));
    };
    const hideTip = () => { tip.hidden = true; world.querySelectorAll('.kc-n.on').forEach(n => n.classList.remove('on')); };
    const apply = () => {
      clamp();
      const t = 'translate(' + s.tx + ' ' + s.ty + ') scale(' + s.k + ')';
      world.setAttribute('transform', t);
      dots.setAttribute('patternTransform', t);
      zoomLabel.textContent = Math.round(s.k * 100) + '%';
      const mv = mini.querySelector('.kc-mv');
      if (mv && s.mini) {
        const b = s.layout.bounds, ms = mini.clientWidth / b.w;
        mv.setAttribute('x', (-s.tx / s.k - b.x) * ms); mv.setAttribute('y', (-s.ty / s.k - b.y) * ms);
        mv.setAttribute('width', vw() / s.k * ms); mv.setAttribute('height', vh() / s.k * ms);
      }
      if (!tip.hidden) hideTip();
    };
    const fit = () => {
      const b = s.layout.bounds;
      s.k = fitK(); s.tx = INSET + (vw() - INSET - b.w * s.k) / 2 - b.x * s.k; s.ty = (vh() - b.h * s.k) / 2 - b.y * s.k;
      apply();
    };
    const zoomAt = (f, px, py) => { const k = Math.max(0.3, Math.min(2.5, s.k * f)); s.tx = px - (px - s.tx) * k / s.k; s.ty = py - (py - s.ty) * k / s.k; s.k = k; apply(); };
    // Fitted, unless that shrinks text past reading: then 90%, at the start.
    const open = () => {
      const b = s.layout.bounds, k = fitK();
      if (k >= 0.62) fit();
      else {
        s.k = 0.9;
        if (spec.direction === 'right') { s.tx = INSET - b.x * s.k; s.ty = (vh() - b.h * s.k) / 2 - b.y * s.k; }
        else { s.tx = (vw() - b.w * s.k) / 2 - b.x * s.k; s.ty = 8 - b.y * s.k; }
        apply();
      }
      const show = spec.minimap === true || (spec.minimap !== false && k < 0.8);
      s.mini = show;
      mini.style.display = show ? '' : 'none';
      if (show) {
        const ms = Math.min(Math.min(132, Math.max(80, vw() * 0.22)) / b.w, Math.min(96, vh() * 0.3) / b.h);
        const width = Math.round(b.w * ms), height = Math.max(16, Math.round(b.h * ms));
        mini.setAttribute('width', width); mini.setAttribute('height', height); mini.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
        mini.innerHTML = s.layout.nodes.map(n => '<rect class="kc-mn" style="--c:' + esc(n.shape === 'note' ? 'var(--muted-foreground)' : color(kinds[n.kind] && kinds[n.kind].color)) + '" x="' + (n.x - b.x) * ms + '" y="' + (n.y - b.y) * ms + '" width="' + n.w * ms + '" height="' + n.h * ms + '" rx="1.5"/>').join('') + '<rect class="kc-mv" rx="2"/>';
        apply();
      }
    };
    // The full view is the host's to say (data-kanna-view="full", set before
    // this runs), never guessed from the window. There only the page's last
    // canvas grows to the bottom of the frame: one diagram to a pane, and the
    // ones above it keep their inline height rather than each taking a pane.
    const MARGIN = 16;
    const grows = () => {
      if (document.documentElement.getAttribute('data-kanna-view') !== 'full') return false;
      const all = document.querySelectorAll('.kanna-canvas');
      return all[all.length - 1] === element;
    };
    const size = () => {
      const room = grows() ? innerHeight - (view.getBoundingClientRect().top + scrollY) - MARGIN : NaN;
      view.style.height = canvasHeight(s.layout.bounds, element.clientWidth || 600, INSET, room) + 'px';
    };
    const render = () => { draw(); size(); s.moved = false; open(); };

    const showTip = g => {
      const n = s.layout.nodes.find(node => node.id === g.dataset.id);
      if (!n) return;
      world.querySelectorAll('.kc-n.on').forEach(x => x !== g && x.classList.remove('on'));
      g.classList.add('on');
      tip.innerHTML = '<b>' + esc(n.label.replace(/\\n/g, ' ')) + '</b>' + (n.detail || esc(n.sub));
      if (!n.detail && !n.sub) { tip.hidden = true; return; }
      tip.hidden = false;
      const box = element.getBoundingClientRect(), r = g.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
      const left = Math.max(0, Math.min(box.width - w, r.left - box.left + r.width / 2 - w / 2));
      let top = r.bottom - box.top + 8;
      if (top + h > box.height) top = r.top - box.top - h - 8;
      tip.style.left = left + 'px'; tip.style.top = Math.max(0, Math.min(box.height - h, top)) + 'px';
    };
    world.addEventListener('pointerover', event => { const g = event.target.closest('.kc-n'); if (g && event.pointerType === 'mouse' && !view.classList.contains('drag')) showTip(g); });
    world.addEventListener('pointerout', event => { const g = event.target.closest('.kc-n'); if (g && event.pointerType === 'mouse' && !g.contains(event.relatedTarget)) hideTip(); });
    world.addEventListener('focusin', event => { const g = event.target.closest('.kc-n'); if (g) showTip(g); });
    world.addEventListener('focusout', hideTip);

    const controls = view.querySelector('.kc-ctl');
    controls.addEventListener('pointerdown', event => event.stopPropagation());
    controls.addEventListener('click', event => {
      const z = event.target.closest('button') && event.target.closest('button').dataset.z;
      s.moved = true;
      if (z === 'in') zoomAt(1.25, vw() / 2, vh() / 2); else if (z === 'out') zoomAt(0.8, vw() / 2, vh() / 2); else if (z === 'fit') fit();
    });
    const toMini = event => {
      const b = s.layout.bounds, r = mini.getBoundingClientRect(), ms = r.width / b.w;
      const wx = (event.clientX - r.left) / ms + b.x, wy = (event.clientY - r.top) / ms + b.y;
      s.tx = vw() / 2 - wx * s.k; s.ty = vh() / 2 - wy * s.k; s.moved = true; apply();
    };
    mini.addEventListener('pointerdown', event => { event.stopPropagation(); try { mini.setPointerCapture(event.pointerId); } catch {} toMini(event); });
    mini.addEventListener('pointermove', event => { if (mini.hasPointerCapture && mini.hasPointerCapture(event.pointerId)) toMini(event); });

    const pointers = new Map();
    let drag = null, pinch = null;
    view.addEventListener('pointerdown', event => {
      if (event.button > 0) return;
      try { view.setPointerCapture(event.pointerId); } catch {}
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, touch: event.pointerType === 'touch' });
      if (pointers.size === 1) drag = { x: event.clientX, y: event.clientY, tx: s.tx, ty: s.ty, moved: false, touch: event.pointerType === 'touch' };
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()], r = view.getBoundingClientRect();
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, k: s.k, tx: s.tx, ty: s.ty, mx: (a.x + b.x) / 2 - r.left, my: (a.y + b.y) / 2 - r.top };
        if (drag) drag.moved = true;
      }
    });
    view.addEventListener('pointermove', event => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()], r = view.getBoundingClientRect();
        const k = Math.max(0.3, Math.min(2.5, pinch.k * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d));
        const mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top;
        s.k = k; s.tx = mx - (pinch.mx - pinch.tx) * k / pinch.k; s.ty = my - (pinch.my - pinch.ty) * k / pinch.k; s.moved = true; apply();
      } else if (drag && pointers.size === 1) {
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > 4) { drag.moved = true; view.classList.add('drag'); hideTip(); }
        // One finger moves the canvas sideways only: up and down is the chat's.
        if (drag.moved) { s.tx = drag.tx + dx; if (!drag.touch) s.ty = drag.ty + dy; s.moved = true; apply(); }
      }
    });
    const end = event => {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0) {
        if (drag && !drag.moved && event.type === 'pointerup') {
          const hit = document.elementFromPoint(event.clientX, event.clientY);
          const g = hit && hit.closest('.kc-n');
          if (g && element.contains(g)) { if (g.classList.contains('on') && !tip.hidden) hideTip(); else showTip(g); } else hideTip();
        }
        drag = null; view.classList.remove('drag');
      }
    };
    view.addEventListener('pointerup', end); view.addEventListener('pointercancel', end);
    let hintTimer = 0;
    view.addEventListener('wheel', event => {
      const r = view.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); s.moved = true; zoomAt(Math.exp(-event.deltaY * 0.01), event.clientX - r.left, event.clientY - r.top); }
      else if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) { event.preventDefault(); s.moved = true; s.tx -= event.deltaX; apply(); }
      else { hint.classList.add('show'); clearTimeout(hintTimer); hintTimer = setTimeout(() => hint.classList.remove('show'), 1100); }
    }, { passive: false });
    view.addEventListener('keydown', event => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key, step = 48;
      if (key === '+' || key === '=') zoomAt(1.25, vw() / 2, vh() / 2);
      else if (key === '-') zoomAt(0.8, vw() / 2, vh() / 2);
      else if (key === '0') fit();
      else if (key === 'Escape') { hideTip(); return; }
      else if (event.target !== view) return;
      else if (key === 'ArrowLeft') s.tx += step; else if (key === 'ArrowRight') s.tx -= step;
      else if (key === 'ArrowUp') s.ty += step; else if (key === 'ArrowDown') s.ty -= step;
      else return;
      event.preventDefault(); event.stopPropagation(); s.moved = true; apply();
    });
    document.addEventListener('click', event => { if (!element.contains(event.target)) hideTip(); });

    render();
    // Wider or narrower, the viewport is sized again, and refitted unless the reader has moved it.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
      const width = element.clientWidth;
      if (!width || width === s.width) return;
      s.width = width; size();
      if (!s.moved) open(); else apply();
    }).observe(element);
    s.width = element.clientWidth;
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { const moved = s.moved; draw(); size(); if (moved) apply(); else open(); });
    // The full view's pane can change height, and a canvas made after this one
    // takes over growing: sized again once the page's scripts have run, at
    // load, and whenever the frame resizes, refitted unless the reader has moved it.
    const resized = () => {
      const before = view.style.height;
      size();
      if (view.style.height !== before) { if (!s.moved) open(); else apply(); }
    };
    addEventListener('resize', resized);
    addEventListener('load', resized);
    requestAnimationFrame(resized);
    return { fit, update(next) { spec = next || {}; render(); } };
  };
})();`
