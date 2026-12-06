const goldenAngle = Math.PI * (3 - Math.sqrt(5));
const DEG = Math.PI / 180;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const scale = (p, r) => ({ x: p.x * r, y: p.y * r, z: p.z * r });
const len = p => Math.hypot(p.x, p.y, p.z);
const norm = p => {
  const l = len(p);
  return l > 1e-9 ? { x: p.x / l, y: p.y / l, z: p.z / l } : { x: 0, y: 1, z: 0 };
};

function direction(longitude, height) {
  const horizontal = Math.sqrt(Math.max(0, 1 - height * height));
  return { x: horizontal * Math.sin(longitude), y: horizontal * Math.cos(longitude), z: height };
}

export function fibonacciDirection(index, count) {
  return direction(index * goldenAngle, 1 - 2 * (index + 0.5) / count);
}

/**
 * Orthonormal tangent frame (u = screen right / 2D +x, v = screen down / 2D +y)
 * at unit sphere center `c`, matching `spatialProjection.ts` orthographic camera
 * when `faceSpherePoint(c)` faces `c` head-on.
 */
function tangentBasis(c) {
  const h = Math.hypot(c.x, c.y);
  if (h < 1e-6) {
    const sign = c.z >= 0 ? 1 : -1;
    return {
      u: { x: 1, y: 0, z: 0 },
      v: { x: 0, y: sign, z: 0 },
    };
  }
  return {
    u: { x: c.y / h, y: -c.x / h, z: 0 },
    v: { x: (c.z * c.x) / h, y: (c.z * c.y) / h, z: -h },
  };
}

/**
 * Inverse orthographic lift from a 2D coordinate frame centered at (ox, oy)
 * with uniform tangent scale `k` onto the unit sphere centered at unit vector `c`.
 * Viewing this patch head-on with an orthographic camera recovers (x, y) with 0 distortion.
 */
function createPatchMapping(id, centerDir, ox, oy, k, maxSin = Math.sin(82 * DEG)) {
  const c = norm(centerDir);
  const { u, v } = tangentBasis(c);
  function liftDir(x, y) {
    let X = (x - ox) * k;
    let Y = (y - oy) * k;
    const r2 = X * X + Y * Y;
    if (r2 > maxSin * maxSin) {
      const s = maxSin / Math.sqrt(r2);
      X *= s;
      Y *= s;
    }
    const w = Math.sqrt(Math.max(0, 1 - X * X - Y * Y));
    return {
      x: X * u.x + Y * v.x + w * c.x,
      y: X * u.y + Y * v.y + w * c.y,
      z: X * u.z + Y * v.z + w * c.z,
    };
  }
  function unlift(dir) {
    if (dot(dir, c) <= 0.01) return null;
    return {
      x: ox + dot(dir, u) / k,
      y: oy + dot(dir, v) / k,
    };
  }
  return { id, c, u, v, ox, oy, k, liftDir, unlift };
}

function emptyBox() {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

function includeRect(box, r) {
  if (!r || !(r.width > 0) || !(r.height > 0)) return;
  if (r.x < box.minX) box.minX = r.x;
  if (r.y < box.minY) box.minY = r.y;
  if (r.x + r.width > box.maxX) box.maxX = r.x + r.width;
  if (r.y + r.height > box.maxY) box.maxY = r.y + r.height;
}

function includePoint(box, x, y, pad = 24) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (x - pad < box.minX) box.minX = x - pad;
  if (y - pad < box.minY) box.minY = y - pad;
  if (x + pad > box.maxX) box.maxX = x + pad;
  if (y + pad > box.maxY) box.maxY = y + pad;
}

function finalizeBox(box) {
  if (!Number.isFinite(box.minX)) {
    return { x: -60, y: -40, width: 120, height: 80, cx: 0, cy: 0, r2d: Math.hypot(60, 40) };
  }
  const width = Math.max(40, box.maxX - box.minX);
  const height = Math.max(40, box.maxY - box.minY);
  const cx = (box.minX + box.maxX) / 2;
  const cy = (box.minY + box.maxY) / 2;
  return { x: box.minX, y: box.minY, width, height, cx, cy, r2d: Math.hypot(width / 2, height / 2) };
}

/**
 * Pack a leaf set of 2D nodes into a tight circle centered at (0, 0).
 * Keeps 1:1 2D layout whenever aspect <= 1.45; gently softens extreme strip aspect ratios
 * without flipping left/right/top/bottom order or collapsing spacing.
 */
function packLeafNodes(ownedNodes, fallbackRect) {
  const localNodes = new Map();
  if (!ownedNodes.length) {
    const r = fallbackRect
      ? clamp(Math.min(fallbackRect.width, fallbackRect.height) * 0.42, 34, 90)
      : 42;
    const origCx = fallbackRect ? fallbackRect.x + fallbackRect.width / 2 : 0;
    const origCy = fallbackRect ? fallbackRect.y + fallbackRect.height / 2 : 0;
    return { radius: r, localNodes, origCx, origCy };
  }
  if (ownedNodes.length === 1) {
    const only = ownedNodes[0];
    localNodes.set(only.id, { x: 0, y: 0 });
    return { radius: 46, localNodes, origCx: only.x, origCy: only.y };
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of ownedNodes) {
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const spanX = Math.max(0, maxX - minX);
  const spanY = Math.max(0, maxY - minY);
  const minSpan = Math.max(56, Math.min(spanX, spanY));
  const maxSpan = Math.max(spanX, spanY);
  const aspect = maxSpan / minSpan;

  let scaleX = 1;
  let scaleY = 1;
  if (aspect > 1.45 && maxSpan > 1) {
    const targetAspect = Math.min(1.68, 1.45 + (aspect - 1.45) * 0.16);
    const minCompress = Math.max(0.32, (36 * Math.sqrt(ownedNodes.length)) / maxSpan);
    const compress = clamp(targetAspect / aspect, minCompress, 1);
    if (spanX >= spanY) scaleX = compress;
    else scaleY = compress;
  }

  let maxDist = 0;
  for (const n of ownedNodes) {
    const lx = (n.x - cx) * scaleX;
    const ly = (n.y - cy) * scaleY;
    localNodes.set(n.id, { x: lx, y: ly });
    const d = Math.hypot(lx, ly);
    if (d > maxDist) maxDist = d;
  }

  // Gentle 1-pass overlap guard if an extreme strip compressed two close points together.
  if (scaleX < 1 || scaleY < 1) {
    const entries = [...localNodes.entries()];
    const minSep = 26;
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const a = entries[i][1], b = entries[j][1];
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          if (d < minSep) {
            const ang = d > 1e-4 ? Math.atan2(dy, dx) : ((i * 7 + j * 13) * goldenAngle);
            const push = (minSep - d) * 0.5;
            a.x -= Math.cos(ang) * push;
            a.y -= Math.sin(ang) * push;
            b.x += Math.cos(ang) * push;
            b.y += Math.sin(ang) * push;
          }
        }
      }
    }
    maxDist = 0;
    for (const [, p] of entries) {
      const d = Math.hypot(p.x, p.y);
      if (d > maxDist) maxDist = d;
    }
  }

  const pad = Math.max(28, maxDist * 0.14 + 18);
  return { radius: Math.max(52, maxDist + pad), localNodes, origCx: cx, origCy: cy };
}

/**
 * Deterministic 2D-guided circle packing for a list of sibling circles (subgroups + direct nodes).
 * Preserves 2D left/right/top/bottom topology while strictly eliminating sibling overlap and
 * enclosing everything snugly inside a single parent circle centered at (0, 0).
 */
function packSiblingCircles(items) {
  if (!items.length) return { radius: 46, centers: new Map() };
  if (items.length === 1) {
    const only = items[0];
    const pad = Math.max(18, only.r * 0.14 + 12);
    return { radius: only.r + pad, centers: new Map([[only.id, { x: 0, y: 0 }]]) };
  }

  // Compute 2D center & natural spread of original anchors.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let sumR = 0;
  for (const it of items) {
    if (it.origX < minX) minX = it.origX;
    if (it.origX > maxX) maxX = it.origX;
    if (it.origY < minY) minY = it.origY;
    if (it.origY > maxY) maxY = it.origY;
    sumR += it.r;
  }
  const origCx = (minX + maxX) / 2;
  const origCy = (minY + maxY) / 2;
  const avgR = sumR / items.length;
  const gap = clamp(avgR * 0.15, 16, 46);

  // Softly compress massive empty 2D voids between sibling groups while keeping compass order intact.
  const totalArea = items.reduce((s, it) => s + Math.PI * (it.r + gap * 0.5) ** 2, 0);
  const idealRadius = Math.sqrt(totalArea / Math.PI) * 1.18;
  const origSpan = Math.max(1, Math.hypot((maxX - minX) / 2, (maxY - minY) / 2));
  const initScale = origSpan > idealRadius * 1.35 ? (idealRadius * 1.25) / origSpan : 1;

  const nodes = items.map((it, idx) => {
    const tx = (it.origX - origCx) * initScale;
    const ty = (it.origY - origCy) * initScale;
    return { id: it.id, r: it.r, x: tx, y: ty, tx, ty, idx };
  });

  // 1) Relaxation phase: separate overlaps + gentle gravity & 2D bearing tether.
  const relaxSteps = 34;
  for (let step = 0; step < relaxSteps; step++) {
    const tether = 0.08 * (1 - step / relaxSteps);
    const gravity = 0.045 * (1 - step / relaxSteps);
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        const minDist = a.r + b.r + gap;
        if (dist < minDist) {
          let ux, uy;
          if (dist > 1e-4) {
            ux = dx / dist;
            uy = dy / dist;
          } else {
            const ang = ((a.idx * 7 + b.idx * 13) * goldenAngle);
            ux = Math.cos(ang);
            uy = Math.sin(ang);
          }
          const overlap = (minDist - dist) * 0.62;
          const weightSum = a.r + b.r || 1;
          const moveA = overlap * (b.r / weightSum);
          const moveB = overlap * (a.r / weightSum);
          a.x -= ux * moveA;
          a.y -= uy * moveA;
          b.x += ux * moveB;
          b.y += uy * moveB;
        }
      }
    }
    for (const n of nodes) {
      n.x += (n.tx - n.x) * tether - n.x * gravity;
      n.y += (n.ty - n.y) * tether - n.y * gravity;
    }
  }

  // 2) Strict zero-overlap polish pass (no pull, pure hard separation).
  // 2) Strict zero-overlap polish pass (no pull, pure hard separation).
  const hasOverlap = () => {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const minDist = a.r + b.r + gap - 0.15;
        const dx = b.x - a.x, dy = b.y - a.y;
        if (dx * dx + dy * dy < minDist * minDist) return true;
      }
    }
    return false;
  };
  for (let pass = 0; pass < 72; pass++) {
    let anyOverlap = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        const minDist = a.r + b.r + gap;
        if (dist < minDist - 0.1) {
          anyOverlap = true;
          let ux, uy;
          if (dist > 1e-4) {
            ux = dx / dist;
            uy = dy / dist;
          } else {
            const ang = ((a.idx * 7 + b.idx * 13) * goldenAngle);
            ux = Math.cos(ang);
            uy = Math.sin(ang);
          }
          const push = (minDist - dist) * 0.52;
          a.x -= ux * push;
          a.y -= uy * push;
          b.x += ux * push;
          b.y += uy * push;
        }
      }
    }
    if (!anyOverlap) break;
  }

  // Deterministic order-preserving multi-row shelf fallback when relaxation cannot unwind
  // extreme collinear / high-N sibling configurations (mathematically guarantees 0 overlaps, P1-6).
  if (hasOverlap()) {
    const spanX = maxX - minX, spanY = maxY - minY;
    const bandH = Math.max(avgR * 1.5, 1);
    const ordered = [...nodes].sort((a, b) => {
      const ia = items[a.idx], ib = items[b.idx];
      if (spanX >= spanY * 1.8) {
        return ia.origX - ib.origX || ia.origY - ib.origY || ia.id.localeCompare(ib.id);
      }
      if (spanY >= spanX * 1.8) {
        return ia.origY - ib.origY || ia.origX - ib.origX || ia.id.localeCompare(ib.id);
      }
      const rowA = Math.round(ia.origY / bandH), rowB = Math.round(ib.origY / bandH);
      return rowA - rowB || ia.origX - ib.origX || ia.id.localeCompare(ib.id);
    });
    const cols = Math.max(2, Math.ceil(Math.sqrt(ordered.length * 1.15)));
    const rows = [];
    for (let i = 0; i < ordered.length; i += cols) rows.push(ordered.slice(i, i + cols));
    const rowMetrics = rows.map(row => {
      let maxR = 0, width = 0;
      for (let c = 0; c < row.length; c++) {
        if (row[c].r > maxR) maxR = row[c].r;
        width += row[c].r * 2 + (c > 0 ? gap : 0);
      }
      return { row, maxR, width };
    });
    let totalH = 0;
    for (let r = 0; r < rowMetrics.length; r++) {
      totalH += rowMetrics[r].maxR * 2 + (r > 0 ? gap : 0);
    }
    let curY = -totalH / 2;
    for (const { row, maxR, width } of rowMetrics) {
      curY += maxR;
      let curX = -width / 2;
      for (const n of row) {
        curX += n.r;
        n.x = curX;
        n.y = curY;
        curX += n.r + gap;
      }
      curY += maxR + gap;
    }
  }

  // 3) Tight minimal enclosing circle center via bbox midpoint + 2-step farthest refinement.
  let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity;
  for (const n of nodes) {
    if (n.x - n.r < bMinX) bMinX = n.x - n.r;
    if (n.x + n.r > bMaxX) bMaxX = n.x + n.r;
    if (n.y - n.r < bMinY) bMinY = n.y - n.r;
    if (n.y + n.r > bMaxY) bMaxY = n.y + n.r;
  }
  let cx = (bMinX + bMaxX) / 2;
  let cy = (bMinY + bMaxY) / 2;
  for (let iter = 0; iter < 6; iter++) {
    let farNode = nodes[0], farDist = -1;
    for (const n of nodes) {
      const d = Math.hypot(n.x - cx, n.y - cy) + n.r;
      if (d > farDist) { farDist = d; farNode = n; }
    }
    const dx = farNode.x - cx, dy = farNode.y - cy;
    const dl = Math.hypot(dx, dy);
    if (dl < 1e-4) break;
    // Small nudge toward farthest boundary point reduces enclosing radius monotonically.
    const step = 0.14 / (iter + 1);
    const candX = cx + dx * step;
    const candY = cy + dy * step;
    let candMax = 0;
    for (const n of nodes) {
      const d = Math.hypot(n.x - candX, n.y - candY) + n.r;
      if (d > candMax) candMax = d;
    }
    if (candMax < farDist) { cx = candX; cy = candY; }
  }

  let maxExtent = 0;
  const centers = new Map();
  for (const n of nodes) {
    const nx = n.x - cx;
    const ny = n.y - cy;
    centers.set(n.id, { x: nx, y: ny });
    const d = Math.hypot(nx, ny) + n.r;
    if (d > maxExtent) maxExtent = d;
  }
  const pad = Math.max(20, maxExtent * 0.08 + 14);
  return { radius: Math.max(54, maxExtent + pad), centers };
}

/** Sample a smooth 2D circle perimeter and lift all vertices onto the sphere via `mapping`. */
function sampleCircleFrame(cx, cy, r, mapping, radius, segments) {
  const pts = [];
  for (let i = 0; i < segments; i++) {
    const a = (2 * Math.PI * i) / segments;
    pts.push(scale(mapping.liftDir(cx + r * Math.cos(a), cy + r * Math.sin(a)), radius));
  }
  return pts;
}

function buildCircleGroupFrame(group, circle, mapping, radius) {
  const { x: cx, y: cy, r } = circle;
  const capDir = mapping.liftDir(cx, cy);
  const highPoints = sampleCircleFrame(cx, cy, r, mapping, radius, 40);
  const lowPoints = sampleCircleFrame(cx, cy, r, mapping, radius, 20);

  let minDot = 1;
  for (const p of highPoints) {
    const d = dot({ x: p.x / radius, y: p.y / radius, z: p.z / radius }, capDir);
    if (d < minDot) minDot = d;
  }
  const trueAngle = Math.acos(clamp(minDot, -1, 1));
  const capAngle = Math.min(Math.PI / 2 - 0.02, trueAngle + 0.015);
  // Anchor chapter pill right near the top rim of the circular territory.
  const titleDir = mapping.liftDir(cx, cy - r * 0.94);

  return {
    frame: {
      id: group.id,
      depth: group.depth,
      parent: group.parent,
      capDir,
      capSin: Math.sin(capAngle),
      capCos: Math.cos(capAngle),
      shortSpan: 2 * r * mapping.k,
      highPoints,
      lowPoints,
    },
    anchorDir: capDir,
    titleDir,
    angularRadius: trueAngle,
  };
}

/**
 * Place K >= 3 top-level chapter circular patches around the 360° sphere while preserving
 * 2D left/right/top/bottom relative order, keeping chapters away from awkward
 * dead-on poles for small K, and strictly guaranteeing disjoint angular caps.
 */
function placeChapterPatches(items) {
  const K = items.length;
  const globalBox = emptyBox();
  for (const item of items) {
    includePoint(globalBox, item.origCx, item.origCy, item.packedRadius * 0.5);
  }
  const gb = finalizeBox(globalBox);

  let minCx = Infinity, maxCx = -Infinity, minCy = Infinity, maxCy = -Infinity;
  for (const item of items) {
    if (item.origCx < minCx) minCx = item.origCx;
    if (item.origCx > maxCx) maxCx = item.origCx;
    if (item.origCy < minCy) minCy = item.origCy;
    if (item.origCy > maxCy) maxCy = item.origCy;
  }
  const spreadX = Math.max(1, maxCx - minCx);
  const spreadY = Math.max(1, maxCy - minCy);
  const halfW = Math.max(1, gb.width / 2);
  const halfH = Math.max(1, gb.height / 2);

  const orderX = items.map((_, i) => i).sort((a, b) => items[a].origCx - items[b].origCx || items[a].id.localeCompare(items[b].id));
  const rankX = new Array(K);
  orderX.forEach((idx, r) => { rankX[idx] = r; });

  const orderY = items.map((_, i) => i).sort((a, b) => items[a].origCy - items[b].origCy || items[a].id.localeCompare(items[b].id));
  const rankY = new Array(K);
  orderY.forEach((idx, r) => { rankY[idx] = r; });

  const isRowLine = spreadY < 0.25 * spreadX;
  const isColLine = spreadX < 0.25 * spreadY;

  const initialDirs = items.map((item, i) => {
    let lon, lat;
    if (isRowLine) {
      const frac = K > 1 ? (rankX[i] / K - 0.5 + 0.5 / K) : 0;
      lon = frac * 2 * Math.PI * 0.92;
      lat = (rankX[i] % 2 === 0 ? 1 : -1) * 0.24;
    } else if (isColLine) {
      const frac = K > 1 ? (rankY[i] / K - 0.5 + 0.5 / K) : 0;
      lon = frac * 2 * Math.PI * 0.88;
      lat = -frac * 0.65;
    } else {
      const nx = clamp((item.origCx - gb.cx) / halfW, -1, 1);
      const ny = clamp((item.origCy - gb.cy) / halfH, -1, 1);
      lon = nx * 0.80 * Math.PI + (i * 1.7e-3);
      lat = -ny * 0.54 * (Math.PI / 2) + (i * 1.1e-3);
    }
    return direction(lon, Math.sin(lat));
  });

  const weights = items.map(item => Math.sqrt(Math.max(2, item.nodeCount + 0.65 * item.groupCount)));
  const totalWeightSq = weights.reduce((s, w) => s + w * w, 0);
  const idealRadii = weights.map(w => {
    const share = 0.74 * (w * w) / Math.max(1e-6, totalWeightSq);
    return Math.acos(clamp(1 - 2 * share, -0.35, 0.995));
  });

  const maxLatSin = K <= 12 ? Math.sin(56 * DEG) : Math.sin(76 * DEG);
  const dirs = initialDirs.map(d => ({ ...d }));

  const iterations = 64;
  for (let iter = 0; iter < iterations; iter++) {
    const forces = dirs.map(() => ({ x: 0, y: 0, z: 0 }));
    for (let i = 0; i < K; i++) {
      for (let j = i + 1; j < K; j++) {
        const a = dirs[i], b = dirs[j];
        const cosAngle = clamp(dot(a, b), -1, 1);
        const angle = Math.acos(cosAngle);
        let dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
        let dLen = Math.hypot(dx, dy, dz);
        if (dLen < 1e-5) {
          const fallback = fibonacciDirection(i * 7 + j, K * 8);
          dx = fallback.x; dy = fallback.y; dz = fallback.z;
          dLen = len(fallback);
        }
        const nx = dx / dLen, ny = dy / dLen, nz = dz / dLen;
        const desired = Math.min(2.15, (idealRadii[i] + idealRadii[j]) * 1.12);
        const overlapPush = angle < desired ? 1.55 * (desired - angle) / Math.max(0.10, angle) : 0;
        const spreadPush = 0.16 * (idealRadii[i] + idealRadii[j]) / Math.max(0.28, angle * angle);
        const mag = overlapPush + spreadPush;
        forces[i].x += nx * mag; forces[i].y += ny * mag; forces[i].z += nz * mag;
        forces[j].x -= nx * mag; forces[j].y -= ny * mag; forces[j].z -= nz * mag;
      }
    }

    const tether = 0.15 * (1 - iter / iterations);
    const step = 0.22 * (1 - 0.55 * iter / iterations);
    for (let i = 0; i < K; i++) {
      const c = dirs[i], f = forces[i], init = initialDirs[i];
      f.x += (init.x - c.x) * tether;
      f.y += (init.y - c.y) * tether;
      f.z += (init.z - c.z) * tether;
      if (Math.abs(c.z) > maxLatSin) {
        const excess = Math.abs(c.z) - maxLatSin;
        f.z -= Math.sign(c.z) * excess * 2.2;
      }
      const radial = dot(f, c);
      let tx = f.x - radial * c.x;
      let ty = f.y - radial * c.y;
      let tz = f.z - radial * c.z;
      const tLen = Math.hypot(tx, ty, tz);
      if (tLen > 1e-6) {
        const move = Math.min(0.24, tLen * step);
        const s = move / tLen;
        dirs[i] = norm({ x: c.x + tx * s, y: c.y + ty * s, z: c.z + tz * s });
      }
    }
  }

  const distMatrix = Array.from({ length: K }, () => new Float64Array(K));
  let minPair = Math.PI;
  for (let i = 0; i < K; i++) {
    for (let j = i + 1; j < K; j++) {
      const ang = Math.acos(clamp(dot(dirs[i], dirs[j]), -1, 1));
      distMatrix[i][j] = ang;
      distMatrix[j][i] = ang;
      if (ang < minPair) minPair = ang;
    }
  }

  const gap = Math.min(3.6 * DEG, minPair * 0.24);
  const maxCapAlpha = K <= 6 ? 45 * DEG : K <= 12 ? 40 * DEG : 34 * DEG;

  const alphas = new Float64Array(K);
  for (let i = 0; i < K; i++) {
    let limit = maxCapAlpha;
    for (let j = 0; j < K; j++) {
      if (i === j) continue;
      const share = Math.max(0.01, (distMatrix[i][j] - gap) * (weights[i] / (weights[i] + weights[j])));
      if (share < limit) limit = share;
    }
    alphas[i] = Math.max(0.01, limit);
  }

  const byWeightDesc = items.map((_, i) => i).sort((a, b) => weights[b] - weights[a] || items[a].id.localeCompare(items[b].id));
  for (let pass = 0; pass < 2; pass++) {
    for (const i of byWeightDesc) {
      let limit = maxCapAlpha;
      for (let j = 0; j < K; j++) {
        if (i === j) continue;
        const avail = distMatrix[i][j] - gap - alphas[j];
        if (avail < limit) limit = avail;
      }
      if (limit > alphas[i]) {
        alphas[i] = Math.min(maxCapAlpha, alphas[i] + (limit - alphas[i]) * 0.85);
      }
    }
  }

  const rawKs = items.map((item, i) => Math.sin(alphas[i]) / Math.max(1, item.packedRadius));
  const sortedKs = [...rawKs].sort((a, b) => a - b);
  const medianK = sortedKs[Math.floor(sortedKs.length / 2)] || rawKs[0];

  return items.map((item, i) => {
    const minReadableK = Math.sin(Math.min(alphas[i], 10 * DEG)) / Math.max(1, item.packedRadius);
    const cappedK = Math.min(rawKs[i], Math.max(minReadableK, medianK * 1.75));
    const actualAlpha = Math.asin(clamp(cappedK * item.packedRadius, 0.04, 0.99));
    return {
      item,
      dir: dirs[i],
      initialDir: initialDirs[i],
      alpha: actualAlpha,
      k: cappedK,
    };
  });
}

export function sphericalSurface(data, tree, spacing) {
  const counts = new Map();
  function measure(id) {
    let nodes = (tree.owned.get(id) ?? []).length;
    let groups = 0;
    for (const child of tree.children.get(id) ?? []) {
      const sub = measure(child.id);
      nodes += sub.nodes;
      groups += sub.groups + 1;
    }
    const res = { nodes, groups };
    counts.set(id, res);
    return res;
  }

  const roots = data.groups.filter(g => g.parent == null);
  for (const r of roots) measure(r.id);

  // Detect sole master wrapper right under the single canvas root.
  let containerId = roots[0]?.id;
  let soleWrapperId;
  if (roots.length === 1 && containerId) {
    const rootChildren = tree.children.get(containerId) ?? [];
    const rootDirect = tree.owned.get(containerId) ?? [];
    if (rootDirect.length === 0 && rootChildren.length === 1 && (tree.children.get(rootChildren[0].id) ?? []).length >= 1) {
      soleWrapperId = rootChildren[0].id;
      containerId = soleWrapperId;
    }
  }

  // Bottom-up 2D-guided circular packing for any group subtree.
  function packSubtree(group) {
    const childGroups = tree.children.get(group.id) ?? [];
    const ownedNodes = tree.owned.get(group.id) ?? [];
    const origCx = group.rect ? group.rect.x + group.rect.width / 2 : 0;
    const origCy = group.rect ? group.rect.y + group.rect.height / 2 : 0;

    if (!childGroups.length) {
      const leaf = packLeafNodes(ownedNodes, group.rect);
      const localCircles = new Map([[group.id, { x: 0, y: 0, r: leaf.radius }]]);
      return {
        radius: leaf.radius,
        localNodes: leaf.localNodes,
        localCircles,
        origCx: ownedNodes.length ? leaf.origCx : origCx,
        origCy: ownedNodes.length ? leaf.origCy : origCy,
      };
    }

    const childPacked = childGroups.map(cg => ({ group: cg, packed: packSubtree(cg) }));
    const siblingItems = [
      ...childPacked.map(({ group: cg, packed }) => ({
        id: cg.id,
        kind: 'group',
        r: packed.radius,
        origX: packed.origCx,
        origY: packed.origCy,
        packed,
      })),
      ...ownedNodes.map(n => ({
        id: n.id,
        kind: 'node',
        r: 28,
        origX: n.x,
        origY: n.y,
        packed: null,
      })),
    ];

    const layoutRes = packSiblingCircles(siblingItems);
    const localNodes = new Map();
    const localCircles = new Map([[group.id, { x: 0, y: 0, r: layoutRes.radius }]]);

    for (const item of siblingItems) {
      const center = layoutRes.centers.get(item.id) ?? { x: 0, y: 0 };
      if (item.kind === 'node') {
        localNodes.set(item.id, center);
      } else if (item.packed) {
        for (const [nid, pt] of item.packed.localNodes) {
          localNodes.set(nid, { x: center.x + pt.x, y: center.y + pt.y });
        }
        for (const [gid, c] of item.packed.localCircles) {
          localCircles.set(gid, { x: center.x + c.x, y: center.y + c.y, r: c.r });
        }
      }
    }

    return {
      radius: layoutRes.radius,
      localNodes,
      localCircles,
      origCx,
      origCy,
    };
  }

  const radius = spacing * Math.max(1.4, 0.36 * Math.sqrt(data.nodes.length + 0.5 * Math.max(0, data.groups.length - 1)));
  const topChapters = containerId ? (tree.children.get(containerId) ?? []) : [];
  const looseNodes = containerId ? (tree.owned.get(containerId) ?? []) : [];

  // Transparent layout selection: >= 3 top-level chapters → A (360° independent circular patches);
  // flat or 1–2 large chapters → B (whole canvas packed cleanly onto a single front spherical cap).
  const layoutKind = topChapters.length >= 3 ? 'patches' : 'cap';

  const patches = new Map();
  const positions = new Map();
  const nodeCoords = new Map();
  const frames = [];
  const patchMappings = new Map();
  const hitPatches = [];
  let homeDirection = { x: 0, y: 1, z: 0 };

  function registerPackedSubtree(rootGroup, packed, mapping, offsetX = 0, offsetY = 0) {
    const patchId = mapping.id;
    for (const [nid, pt] of packed.localNodes) {
      const px = offsetX + pt.x;
      const py = offsetY + pt.y;
      positions.set(nid, mapping.liftDir(px, py));
      nodeCoords.set(nid, { patchId, x: px, y: py });
    }
    const innerGroups = [];
    const visit = group => {
      const rawCircle = packed.localCircles.get(group.id);
      if (rawCircle) {
        const circle = { x: offsetX + rawCircle.x, y: offsetY + rawCircle.y, r: rawCircle.r };
        const built = buildCircleGroupFrame(group, circle, mapping, radius);
        frames.push(built.frame);
        patches.set(group.id, {
          anchorDir: built.anchorDir,
          titleDir: built.titleDir,
          angularRadius: built.angularRadius,
          nodeCount: counts.get(group.id)?.nodes ?? 0,
          patchId,
        });
        innerGroups.push({ id: group.id, depth: group.depth, circle });
      }
      for (const child of tree.children.get(group.id) ?? []) visit(child);
    };
    visit(rootGroup);
    return innerGroups;
  }

  if (layoutKind === 'patches') {
    const items = topChapters.map(ch => {
      const packed = packSubtree(ch);
      const c = counts.get(ch.id) ?? { nodes: 0, groups: 0 };
      return {
        id: ch.id,
        group: ch,
        packed,
        packedRadius: packed.radius,
        origCx: packed.origCx,
        origCy: packed.origCy,
        nodeCount: c.nodes,
        groupCount: c.groups,
        virtual: false,
      };
    });

    if (looseNodes.length > 0) {
      const loosePack = packLeafNodes(looseNodes, null);
      items.push({
        id: '__loose__',
        group: null,
        packed: { radius: loosePack.radius, localNodes: loosePack.localNodes, localCircles: new Map() },
        packedRadius: loosePack.radius,
        origCx: loosePack.origCx,
        origCy: loosePack.origCy,
        nodeCount: looseNodes.length,
        groupCount: 0,
        virtual: true,
      });
    }

    const placed = placeChapterPatches(items);
    const frontRef = { x: 0, y: 1, z: 0 };
    let bestHomeDot = -Infinity;

    for (const entry of placed) {
      const { item, dir, initialDir, alpha, k } = entry;
      const mapping = createPatchMapping(item.id, dir, 0, 0, k, Math.sin(78 * DEG));
      patchMappings.set(item.id, mapping);

      if (!item.virtual && item.group) {
        const innerGroups = registerPackedSubtree(item.group, item.packed, mapping, 0, 0);
        innerGroups.sort((a, b) => b.depth - a.depth || a.id.localeCompare(b.id));
        hitPatches.push({ mapping, cosLimit: Math.cos(Math.min(Math.PI / 2, alpha + 0.03)), innerGroups });
        const dFront = dot(initialDir, frontRef);
        if (dFront > bestHomeDot) {
          bestHomeDot = dFront;
          homeDirection = dir;
        }
      } else {
        for (const [nid, pt] of item.packed.localNodes) {
          positions.set(nid, mapping.liftDir(pt.x, pt.y));
          nodeCoords.set(nid, { patchId: item.id, x: pt.x, y: pt.y });
        }
      }
    }

    if (soleWrapperId) {
      const wrapDir = norm({ x: homeDirection.x, y: homeDirection.y, z: clamp(homeDirection.z + 0.25, -0.7, 0.7) });
      patches.set(soleWrapperId, {
        anchorDir: wrapDir,
        titleDir: wrapDir,
        angularRadius: Math.PI * 0.48,
        nodeCount: counts.get(soleWrapperId)?.nodes ?? data.nodes.length,
      });
    }
  } else {
    // Scheme B: Single Front Spherical Cap (flat graphs or 1–2 top-level chapters).
    const capDir = { x: 0, y: 1, z: 0 };
    homeDirection = capDir;
    const maxCapAlpha = 54 * DEG;
    const innerGroups = [];

    if (topChapters.length === 0) {
      const flatNodes = [];
      for (const r of roots) {
        for (const n of tree.owned.get(r.id) ?? []) flatNodes.push(n);
      }
      const packed = packLeafNodes(flatNodes, null);
      const k = Math.sin(maxCapAlpha) / Math.max(1, packed.radius);
      const mapping = createPatchMapping('__cap__', capDir, 0, 0, k, Math.sin(80 * DEG));
      patchMappings.set('__cap__', mapping);
      for (const [nid, pt] of packed.localNodes) {
        positions.set(nid, mapping.liftDir(pt.x, pt.y));
        nodeCoords.set(nid, { patchId: '__cap__', x: pt.x, y: pt.y });
      }
      hitPatches.push({ mapping, cosLimit: Math.cos(Math.min(Math.PI / 2, maxCapAlpha + 0.04)), innerGroups });
    } else {
      const chapterPacks = topChapters.map(ch => ({ group: ch, packed: packSubtree(ch) }));
      const directLoose = containerId ? (tree.owned.get(containerId) ?? []) : [];
      const siblingItems = [
        ...chapterPacks.map(({ group: ch, packed }) => ({
          id: ch.id,
          kind: 'group',
          r: packed.radius,
          origX: packed.origCx,
          origY: packed.origCy,
          group: ch,
          packed,
        })),
        ...directLoose.map(n => ({
          id: n.id,
          kind: 'node',
          r: 28,
          origX: n.x,
          origY: n.y,
          group: null,
          packed: null,
        })),
      ];
      const capPacked = packSiblingCircles(siblingItems);
      const k = Math.sin(maxCapAlpha) / Math.max(1, capPacked.radius);
      const mapping = createPatchMapping('__cap__', capDir, 0, 0, k, Math.sin(80 * DEG));
      patchMappings.set('__cap__', mapping);

      for (const item of siblingItems) {
        const center = capPacked.centers.get(item.id) ?? { x: 0, y: 0 };
        if (item.kind === 'node') {
          positions.set(item.id, mapping.liftDir(center.x, center.y));
          nodeCoords.set(item.id, { patchId: '__cap__', x: center.x, y: center.y });
        } else if (item.group && item.packed) {
          innerGroups.push(...registerPackedSubtree(item.group, item.packed, mapping, center.x, center.y));
        }
      }
      if (soleWrapperId) {
        const wrapGroup = tree.groups.get(soleWrapperId);
        if (wrapGroup) {
          const wrapCircle = { x: 0, y: 0, r: capPacked.radius };
          const built = buildCircleGroupFrame(wrapGroup, wrapCircle, mapping, radius);
          frames.push(built.frame);
          patches.set(soleWrapperId, {
            anchorDir: built.anchorDir,
            titleDir: built.titleDir,
            angularRadius: built.angularRadius,
            nodeCount: counts.get(soleWrapperId)?.nodes ?? data.nodes.length,
            patchId: '__cap__',
          });
          innerGroups.push({ id: soleWrapperId, depth: wrapGroup.depth, circle: wrapCircle });
        }
      }
      innerGroups.sort((a, b) => b.depth - a.depth || a.id.localeCompare(b.id));
      hitPatches.push({ mapping, cosLimit: Math.cos(Math.min(Math.PI / 2, maxCapAlpha + 0.04)), innerGroups });
    }
  }

  for (const r of roots) {
    if (!patches.has(r.id)) {
      patches.set(r.id, {
        anchorDir: homeDirection,
        titleDir: homeDirection,
        angularRadius: Math.PI / 2,
        nodeCount: counts.get(r.id)?.nodes ?? data.nodes.length,
      });
    }
  }

  frames.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));

  const groups = data.groups.map(group => {
    const patch = patches.get(group.id) ?? {
      anchorDir: homeDirection,
      titleDir: homeDirection,
      angularRadius: 0.2,
      nodeCount: 0,
    };
    const isWholeSphere = group.parent == null || (layoutKind === 'patches' && group.id === soleWrapperId);
    const extent = isWholeSphere ? radius : radius * Math.sin(patch.angularRadius);
    const center = group.parent == null ? { x: 0, y: 0, z: 0 } : scale(patch.anchorDir, radius);
    return { ...group, shape: 'sphere', center, radius: extent, halfWidth: extent, halfHeight: extent };
  });

  const nodes = data.nodes.map(n => ({
    ...n,
    p: scale(positions.get(n.id) ?? homeDirection, radius),
  }));

  function regionAt(dir, openIds) {
    let bestId;
    let bestDepth = -1;
    let bestNormSq = Infinity;
    for (const hp of hitPatches) {
      if (dot(dir, hp.mapping.c) < hp.cosLimit) continue;
      const pt = hp.mapping.unlift(dir);
      if (!pt) continue;
      for (const entry of hp.innerGroups) {
        if (!openIds.has(entry.id)) continue;
        const { x, y, r } = entry.circle;
        const dx = pt.x - x, dy = pt.y - y;
        const d2 = dx * dx + dy * dy;
        const r2 = r * r;
        if (d2 <= r2) {
          const depth = entry.depth ?? 0;
          const normSq = r2 > 1e-8 ? d2 / r2 : 0;
          if (
            depth > bestDepth ||
            (depth === bestDepth && (normSq < bestNormSq - 1e-9 || (Math.abs(normSq - bestNormSq) <= 1e-9 && (!bestId || entry.id.localeCompare(bestId) < 0))))
          ) {
            bestId = entry.id;
            bestDepth = depth;
            bestNormSq = normSq;
          }
        }
      }
    }
    return bestId;
  }

  function liftInPatch(patchId, x, y, radiusScale = 1) {
    const mapping = patchMappings.get(patchId);
    if (!mapping) return undefined;
    return scale(mapping.liftDir(x, y), radius * radiusScale);
  }

  return {
    groups,
    nodes,
    spacing,
    layerGap: spacing,
    surface: {
      radius,
      layoutKind,
      homeDirection,
      soleWrapperId: layoutKind === 'patches' ? soleWrapperId : undefined,
      patches,
      frames,
      nodeCoords,
      boundaries: [],
      regionAt,
      liftInPatch,
    },
  };
}
