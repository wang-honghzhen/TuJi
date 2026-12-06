// Units are CSS pixels. A node moves at most 1.5 dot radii on screen;
// its projected center stays on its original side of every group outline.
export const maxSpreadPixels=6;
const normalDistance=9.5, importantDistance=11.5, focusDistance=13;
const searchRadius=focusDistance+2*maxSpreadPixels;

function distanceToSegment(p,a,b){
  const dx=b.x-a.x,dy=b.y-a.y;
  const t=Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/(dx*dx+dy*dy||1)));
  return Math.hypot(p.x-a.x-t*dx,p.y-a.y-t*dy);
}

function movementLimit(p,outlines){
  let limit=maxSpreadPixels;
  for(const shape of outlines){
    const reach=limit/.98;
    if(p.x<shape.left-reach||p.x>shape.right+reach||p.y<shape.top-reach||p.y>shape.bottom+reach)continue;
    if(shape.corners){
      for(let i=0;i<4;i++){
        limit=Math.min(limit,.98*distanceToSegment(p,shape.corners[i],shape.corners[(i+1)%4]));
      }
    }else{
      const radius=Math.hypot(p.x-shape.x,p.y-shape.y);
      limit=Math.min(limit,.98*Math.abs(radius-shape.radius));
    }
  }
  return limit;
}

// Fixed per-ID directions disambiguate exact coincidences without relying on
// the previous frame, random numbers, or a discontinuous unit vector at zero.
function direction(id){
  let hash=2166136261;
  for(let i=0;i<id.length;i++)hash=Math.imul(hash^id.charCodeAt(i),16777619);
  const angle=(hash>>>0)*2.399963229728653;
  return [Math.cos(angle),Math.sin(angle)];
}

export function spreadProjectedPoints(points, outlines, {preferred, important, pinned}) {
  const bins = new Map(), pairs = [], particles = [];
  const limitOf = particle => particle.limit ??= movementLimit(particle.p, outlines);
  const MAX_BIN_NEIGHBORS = 14;
  const MAX_PAIRS = 2200;
  for (const p of points) {
    const focus = preferred?.has(p.id), major = important?.has(p.id), fixed = pinned?.has(p.id);
    const particle = {
      p, limit: fixed ? 0 : undefined, direction: undefined, dx: 0, dy: 0,
      spacing: focus ? focusDistance : major ? importantDistance : normalDistance,
      mobility: fixed ? 0 : focus ? .22 : major ? .6 : 1,
    };
    particles.push(particle);
    if (p.x !== p.anchorX || p.y !== p.anchorY) limitOf(particle);
    const bx = Math.floor(p.x / searchRadius), by = Math.floor(p.y / searchRadius);
    if (pairs.length < MAX_PAIRS) {
      for (let x = bx - 1; x <= bx + 1 && pairs.length < MAX_PAIRS; x++) {
        const column = bins.get(x);
        if (!column) continue;
        for (let y = by - 1; y <= by + 1 && pairs.length < MAX_PAIRS; y++) {
          const nearby = column.get(y);
          if (!nearby) continue;
          // At extreme zoom-out (e.g. 400+ dots collapsing into one pixel bin), cap pairwise repulsion
          // to prevent O(N^2) frame spikes while still respecting focal/major particles (P1-12).
          const limit = focus || major ? Math.min(nearby.length, MAX_BIN_NEIGHBORS * 2) : Math.min(nearby.length, MAX_BIN_NEIGHBORS);
          for (let k = 0; k < limit && pairs.length < MAX_PAIRS; k++) {
            const other = nearby[k];
            const clearance = Math.max(particle.spacing, other.spacing);
            const dx = p.x - other.p.x, dy = p.y - other.p.y;
            const distanceSquared = dx * dx + dy * dy;
            // Only check outlines if the two dots could meet at maximum displacement.
            const reach = clearance + 2 * maxSpreadPixels;
            if (distanceSquared >= reach * reach) continue;
            const allowed = clearance + limitOf(particle) + limitOf(other);
            if (distanceSquared >= allowed * allowed) continue;

            // Keep the axis relative to the original projection throughout relaxation.
            let vx = dx, vy = dy;
            if (distanceSquared < 36) {
              const bias = 2.4 * (1 - Math.hypot(dx, dy) / 6);
              const a = particle.direction ??= direction(p.id);
              const b = other.direction ??= direction(other.p.id);
              vx += bias * (a[0] - b[0]);
              vy += bias * (a[1] - b[1]);
            }
            const scale = .72 / (Math.hypot(vx, vy, 2.8) * (particle.mobility + other.mobility + .001));
            pairs.push({a: particle, b: other, clearance, fx: vx * scale, fy: vy * scale});
          }
        }
      }
    }
    let column = bins.get(bx);
    if (!column) { column = new Map(); bins.set(bx, column); }
    const cell = column.get(by);
    if (cell) { if (cell.length < MAX_BIN_NEIGHBORS * 2) cell.push(particle); }
    else column.set(by, [particle]);
  }

  // Isolated dots already at their anchors cannot move in any relaxation round.
  const moving = particles.filter(particle => particle.limit !== undefined);
  for (let round = 0; round < 4; round++) {
    for (const a of moving) { a.dx = 0; a.dy = 0; }
    for (const {a, b, clearance, fx, fy} of pairs) {
      const dx = a.p.x - b.p.x, dy = a.p.y - b.p.y;
      if (dx * dx + dy * dy >= clearance * clearance) continue;
      const push = clearance - Math.hypot(dx, dy);
      a.dx += fx * push * a.mobility; a.dy += fy * push * a.mobility;
      b.dx -= fx * push * b.mobility; b.dy -= fy * push * b.mobility;
    }
    for (const a of moving) {
      const dx = .95 * (a.p.x - a.p.anchorX) + a.dx, dy = .95 * (a.p.y - a.p.anchorY) + a.dy;
      const scale = Math.min(1, a.limit / (Math.hypot(dx, dy) || 1));
      a.p.x = a.p.anchorX + dx * scale;
      a.p.y = a.p.anchorY + dy * scale;
    }
  }
}
