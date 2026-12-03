const R_EARTH = 6371000;
const GPX_NS = "http://www.topografix.com/GPX/1/1";
const MAP_MAX_Z = 22;
const MAP_TILE_Z = 19;
const SLOW = "#f04444";
const FAST = "#3b82f6";
const MARK_HALO = "#2c3036";
let markColor = SLOW;
const START_LINE = "#22c55e";
const END_LINE = "#ef4444";
const COLORS = ["#c2410c", "#1d4ed8", "#047857", "#7c3aed", "#b45309", "#0f766e", "#be123c", "#1e3a8a", "#3f6212", "#9d174d", "#0369a1", "#854d0e"];

const MAP_BASES = {
  topo: {
    src: (z, x, y) => "https://tile.tracestrack.com/topo__/" + z + "/" + x + "/" + y + ".png?key=3e42a34cc017771733149a4097431ecd",
    attr: '&copy; <a href="https://www.tracestrack.com/">Tracestrack</a>, &copy; <a href="https://openstreetmap.org">OpenStreetMap</a> contributors'
  },
  hybrid: {
    src: (z, x, y) => "https://mt" + ((x + y) % 4) + ".google.com/vt/lyrs=y&x=" + x + "&y=" + y + "&z=" + z,
    attr: '&copy; <a href="https://www.google.com/maps">Google</a>'
  }
};

let rides = [];
let mapView = null;
let mapBase = "hybrid";
let plotView = null;
const slowExports = new Map();
let drawMode = null;
let mapApi = null;
const gates = { start: null, end: null };

document.fonts.load('400 4.6em "Tower of Silence"').then(() => {
  const title = document.querySelector("h1");
  if (title) title.classList.add("fonts-ready");
});

document.getElementById("pick").addEventListener("click", () => {
  document.getElementById("files").click();
});

document.getElementById("files").addEventListener("change", async (ev) => {
  const errors = [];
  const next = [];
  const files = [...ev.target.files];
  await Promise.all(files.map(async (file) => {
    try {
      const text = await file.text();
      next.push(parseGpx(text, file.name));
    } catch (err) {
      errors.push(String(err.message || err));
    }
  }));
  next.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const ride of next) ride.on = true;
  rides = next;
  document.getElementById("errors").textContent = errors.join(" ");
  draw();
});

const gradeInput = document.getElementById("grade");
gradeInput.addEventListener("beforeinput", (ev) => {
  if (ev.data && ev.data.includes("-")) ev.preventDefault();
});
gradeInput.addEventListener("input", () => {
  if (gradeInput.value.includes("-")) gradeInput.value = gradeInput.value.replace(/-/g, "");
});
for (const el of document.querySelectorAll("#window, #grade, #speed")) {
  el.addEventListener("input", draw);
}
for (const el of document.querySelectorAll("#speed-side, #grade-side, #grade-dir, #plot-y")) {
  el.addEventListener("change", draw);
}
for (const el of document.querySelectorAll('input[name="cutside"]')) {
  el.addEventListener("change", draw);
}

function parseGpx(text, name) {
  const doc = new DOMParser().parseFromString(text, "text/xml");
  if (doc.querySelector("parsererror")) throw new Error(name + ": not XML");
  const root = doc.documentElement;
  if (!root || root.localName !== "gpx") throw new Error(name + ": root is not gpx");
  const ns = root.namespaceURI;
  if (!ns) throw new Error(name + ": GPX root has no namespace");
  const segs = [];
  for (const trk of root.getElementsByTagNameNS(ns, "trk")) {
    for (const seg of trk.getElementsByTagNameNS(ns, "trkseg")) {
      const pts = [];
      for (const el of seg.getElementsByTagNameNS(ns, "trkpt")) {
        const lat = Number(el.getAttribute("lat"));
        const lon = Number(el.getAttribute("lon"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(name + ": track point without lat/lon");
        const timeEl = el.getElementsByTagNameNS(ns, "time")[0];
        if (!timeEl || !timeEl.textContent.trim()) throw new Error(name + ": track point without time");
        const t = Date.parse(timeEl.textContent.trim());
        if (!Number.isFinite(t)) throw new Error(name + ": unreadable time");
        const eleEl = el.getElementsByTagNameNS(ns, "ele")[0];
        let ele = null;
        if (eleEl && eleEl.textContent.trim() !== "") {
          const n = Number(eleEl.textContent);
          if (Number.isFinite(n)) ele = n;
        }
        if (pts.length && !(t > pts[pts.length - 1].t)) throw new Error(name + ": track times do not increase");
        pts.push({ lat, lon, ele, t });
      }
      if (pts.length >= 2) segs.push(pts);
    }
  }
  if (!segs.length) throw new Error(name + ": no track points");
  return { name, segs };
}

function hav(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * Math.PI / 180;
  const p2 = lat2 * Math.PI / 180;
  const dphi = (lat2 - lat1) * Math.PI / 180;
  const dl = (lon2 - lon1) * Math.PI / 180;
  const h = Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

function chain(pts, dist0, horiz0) {
  const segs = [];
  let dist = dist0;
  let horizAt = horiz0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const horiz = hav(a.lat, a.lon, b.lat, b.lon);
    if (!(horiz > 0)) {
      segs.push({ split: true });
      continue;
    }
    const hasZ = a.ele != null && b.ele != null;
    const len = hasZ ? Math.hypot(horiz, b.ele - a.ele) : horiz;
    segs.push({
      split: false,
      lat0: a.lat, lon0: a.lon, lat1: b.lat, lon1: b.lon,
      ele0: a.ele, ele1: b.ele, t0: a.t, t1: b.t,
      dist0: dist, dist1: dist + len,
      horiz0: horizAt, horiz1: horizAt + horiz
    });
    dist += len;
    horizAt += horiz;
  }
  return { segs, dist, horizAt };
}

function atDist(segs, dist) {
  for (const seg of segs) {
    if (seg.split || dist < seg.dist0 || dist > seg.dist1) continue;
    const span = seg.dist1 - seg.dist0;
    const t = span > 0 ? (dist - seg.dist0) / span : 0;
    let ele = null;
    if (seg.ele0 != null && seg.ele1 != null) ele = seg.ele0 + t * (seg.ele1 - seg.ele0);
    else if (t === 0) ele = seg.ele0;
    else if (t === 1) ele = seg.ele1;
    const hspan = seg.horiz1 - seg.horiz0;
    return {
      lat: seg.lat0 + t * (seg.lat1 - seg.lat0),
      lon: seg.lon0 + t * (seg.lon1 - seg.lon0),
      ele,
      t: seg.t0 + t * (seg.t1 - seg.t0),
      horiz: seg.horiz0 + t * hspan
    };
  }
  return null;
}

function rideSeries(ride, width, gradePct, speedKmh, above, gradeAbove, uphill) {
  const pts = [];
  const axis = [];
  const mapRuns = [];
  const gradeMin = gradePct / 100;
  let dist = 0;
  let horiz = 0;
  for (const segPts of ride.segs) {
    if (pts.length) pts.push(null);
    const built = chain(segPts, dist, horiz);
    const real = built.segs.filter((seg) => !seg.split);
    if (real.length) {
      dist = built.dist;
      horiz = built.horizAt;
      axis.push(...real);
    }
    let current = [];
    const flush = () => {
      if (current.length >= 2) {
        mapRuns.push(current.map((p) => ({
          lat: p.lat, lon: p.lon, dist: p.dist, ele: p.ele, time: p.time
        })));
      }
      current = [];
    };
    const origin = real.length ? real[0].dist0 : dist;
    for (const seg of built.segs) {
      if (seg.split) {
        flush();
        pts.push(null);
        continue;
      }
      const startDist = seg.dist1 - width;
      if (!(width > 0) || startDist < origin) {
        flush();
        continue;
      }
      const start = atDist(real, startDist);
      if (!start) {
        flush();
        continue;
      }
      const dt = (seg.t1 - start.t) / 1000;
      if (!(dt > 0)) {
        flush();
        continue;
      }
      const speed = (seg.dist1 - startDist) / dt * 3.6;
      const runHoriz = seg.horiz1 - start.horiz;
      const hasZ = start.ele != null && seg.ele1 != null;
      let gradePct = null;
      let keep = above ? speed > speedKmh : speed < speedKmh;
      if (hasZ && runHoriz > 0) {
        const climb = (seg.ele1 - start.ele) / runHoriz;
        const directed = uphill ? climb : -climb;
        gradePct = directed * 100;
        const gradeOk = gradeAbove ? directed > gradeMin : directed < gradeMin;
        keep = keep && gradeOk;
      } else if (hasZ) {
        keep = false;
      }
      const sample = {
        y: speed,
        lat: seg.lat1,
        lon: seg.lon1,
        dist: seg.dist1,
        ele: seg.ele1,
        t: seg.t1,
        time: new Date(seg.t1).toISOString(),
        grade: gradePct
      };
      pts.push(sample);
      if (keep) current.push(sample);
      else flush();
    }
    flush();
  }
  return { pts, axis, mapRuns };
}

function limits() {
  return {
    width: Number(document.getElementById("window").value),
    grade: Number(document.getElementById("grade").value),
    speed: Number(document.getElementById("speed").value),
    above: document.getElementById("speed-side").value === "above",
    gradeAbove: document.getElementById("grade-side").value === "above",
    uphill: document.getElementById("grade-dir").value === "up"
  };
}

/** Same predicate as rideSeries keep, using tip speed (km/h) + directed grade (%). */
function passesCheck(speed, grade) {
  const lim = limits();
  if (!Number.isFinite(speed)) return false;
  let keep = lim.above ? speed > lim.speed : speed < lim.speed;
  if (Number.isFinite(grade)) {
    keep = keep && (lim.gradeAbove ? grade > lim.grade : grade < lim.grade);
  }
  return keep;
}

function tipSpeed(p) {
  return Number.isFinite(p.speed) ? p.speed : p.y;
}

/**
 * Mark stroke where the tip would pass — same sampleAtX + passesCheck as hover.
 * Walks mean-path x densely so tip and ink share one predicate.
 */
function markPathData(pts, t0, xScale, yScale) {
  const list = finitePts(pts);
  if (!list.length) return "";
  const x0 = list[0].x;
  const x1 = list[list.length - 1].x;
  if (!(x1 > x0)) {
    const p = sampleAtX(list, x0, t0);
    if (!p || !passesCheck(tipSpeed(p), p.grade) || !Number.isFinite(p.y)) return "";
    const px = xScale(p.x);
    const py = yScale(p.y);
    return "M" + (px - 1.5).toFixed(2) + " " + py.toFixed(2) + " L" + (px + 1.5).toFixed(2) + " " + py.toFixed(2) + " ";
  }
  let step = stepMedian(list);
  if (!(step > 0)) step = (x1 - x0) / 200;
  step = Math.min(Math.max(step / 4, 0.05), Math.max((x1 - x0) / 1500, 0.05));
  let d = "";
  let pen = false;
  for (let x = x0; ; x = x >= x1 ? x1 + 1 : Math.min(x + step, x1)) {
    if (x > x1) break;
    const p = sampleAtX(list, x, t0);
    if (!p || !Number.isFinite(p.y) || !passesCheck(tipSpeed(p), p.grade)) {
      pen = false;
      continue;
    }
    const px = xScale(p.x);
    const py = yScale(p.y);
    if (!pen) {
      d += "M" + px.toFixed(2) + " " + py.toFixed(2) + " ";
      d += "L" + (px + 0.01).toFixed(2) + " " + py.toFixed(2) + " ";
    } else {
      d += "L" + px.toFixed(2) + " " + py.toFixed(2) + " ";
    }
    pen = true;
    if (x >= x1) break;
  }
  return d;
}

function referenceOf(shown) {
  let best = shown[0];
  let bestLen = -1;
  for (const ride of shown) {
    const len = ride.axis.length ? ride.axis[ride.axis.length - 1].dist1 : 0;
    if (len > bestLen) {
      best = ride;
      bestLen = len;
    }
  }
  return best;
}

function localFrame(lat0, lon0) {
  const cos0 = Math.cos(lat0 * Math.PI / 180);
  return {
    xy(lat, lon) {
      return [
        (lon - lon0) * Math.PI / 180 * R_EARTH * cos0,
        (lat - lat0) * Math.PI / 180 * R_EARTH
      ];
    },
    ll(x, y) {
      return {
        lat: lat0 + y / R_EARTH * 180 / Math.PI,
        lon: lon0 + x / (R_EARTH * cos0) * 180 / Math.PI
      };
    }
  };
}

function buildPathPts(raw, frame) {
  const pts = [];
  let s = 0;
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    const [x, y] = frame.xy(p.lat, p.lon);
    if (pts.length) {
      const prev = pts[pts.length - 1];
      const ds = Math.hypot(x - prev.x, y - prev.y);
      if (!(ds > 0)) continue;
      s += ds;
    }
    pts.push({ x, y, s, lat: p.lat, lon: p.lon, t: p.t });
  }
  return pts;
}

function sectionPath(axis, start, end) {
  const a = atDist(axis, start);
  const b = atDist(axis, end);
  if (!a || !b || !(end > start)) return null;
  const raw = [{ lat: a.lat, lon: a.lon, t: a.t }];
  for (const seg of axis) {
    if (seg.split) continue;
    if (!(seg.dist1 > start) || !(seg.dist1 < end)) continue;
    raw.push({ lat: seg.lat1, lon: seg.lon1, t: seg.t1 });
  }
  raw.push({ lat: b.lat, lon: b.lon, t: b.t });
  const frame = localFrame(a.lat, a.lon);
  const pts = buildPathPts(raw, frame);
  if (pts.length < 2) return null;
  return { pts, length: pts[pts.length - 1].s, frame };
}

function pointAtS(pts, s) {
  if (!pts.length) return null;
  if (s <= pts[0].s) return { ...pts[0], s: pts[0].s };
  const last = pts[pts.length - 1];
  if (s >= last.s) return { ...last, s: last.s };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (s > b.s) continue;
    const span = b.s - a.s;
    const u = span > 0 ? (s - a.s) / span : 0;
    const x = lerp(a.x, b.x, u);
    const y = lerp(a.y, b.y, u);
    const ll = a.lat != null ? {
      lat: lerp(a.lat, b.lat, u),
      lon: lerp(a.lon, b.lon, u)
    } : null;
    return {
      x, y, s,
      lat: ll ? ll.lat : a.lat,
      lon: ll ? ll.lon : a.lon,
      t: Number.isFinite(a.t) && Number.isFinite(b.t) ? lerp(a.t, b.t, u) : a.t
    };
  }
  return { ...last, s: last.s };
}

function resamplePath(pts, count) {
  if (pts.length < 2 || count < 2) return pts.slice();
  const total = pts[pts.length - 1].s;
  if (!(total > 0)) return pts.slice(0, 1);
  const out = [];
  for (let i = 0; i < count; i++) {
    const p = pointAtS(pts, total * i / (count - 1));
    if (p) out.push(p);
  }
  return rebuildPathS(out);
}

function rebuildPathS(pts) {
  const out = [];
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (out.length) {
      const prev = out[out.length - 1];
      const ds = Math.hypot(p.x - prev.x, p.y - prev.y);
      if (!(ds > 0)) continue;
      s += ds;
    }
    out.push({ x: p.x, y: p.y, s, lat: p.lat, lon: p.lon, t: p.t });
  }
  return out;
}

function projectForward(pts, qx, qy, minS) {
  if (!pts.length) return null;
  let best = null;
  let bestD = Infinity;
  const floor = Math.max(0, minS);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (b.s < floor) continue;
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const ab2 = abx * abx + aby * aby;
    let u = ab2 > 0 ? ((qx - a.x) * abx + (qy - a.y) * aby) / ab2 : 0;
    if (u < 0) u = 0;
    else if (u > 1) u = 1;
    let s = a.s + u * (b.s - a.s);
    if (s < floor) {
      if (b.s < floor) continue;
      u = (floor - a.s) / (b.s - a.s);
      if (u < 0) u = 0;
      if (u > 1) u = 1;
      s = floor;
    }
    const x = a.x + u * abx;
    const y = a.y + u * aby;
    const d = (qx - x) * (qx - x) + (qy - y) * (qy - y);
    if (d < bestD) {
      bestD = d;
      best = {
        x, y, s,
        lat: lerp(a.lat, b.lat, u),
        lon: lerp(a.lon, b.lon, u),
        t: Number.isFinite(a.t) && Number.isFinite(b.t) ? lerp(a.t, b.t, u) : a.t
      };
    }
  }
  if (best) return best;
  const last = pts[pts.length - 1];
  if (last.s >= floor) return { ...last };
  return null;
}

function pickSeedPath(paths) {
  if (!paths.length) return null;
  if (paths.length === 1) return paths[0];
  let sum = 0;
  for (const p of paths) sum += p.length;
  const avg = sum / paths.length;
  let best = paths[0];
  let bestD = Math.abs(best.length - avg);
  for (let i = 1; i < paths.length; i++) {
    const d = Math.abs(paths[i].length - avg);
    if (d < bestD) {
      best = paths[i];
      bestD = d;
    }
  }
  return best;
}

function meanPathB(paths, count, passes) {
  const usable = paths.filter((p) => p && p.pts && p.pts.length >= 2);
  if (!usable.length) return null;
  const seed = pickSeedPath(usable);
  const frame = seed.frame || localFrame(seed.pts[0].lat, seed.pts[0].lon);
  const aligned = usable.map((path) => rebuildInFrame(path, frame));
  let ref = resamplePath(rebuildInFrame(seed, frame), count);
  const nPass = Math.max(1, passes);
  for (let pass = 0; pass < nPass; pass++) {
    const lastS = aligned.map(() => 0);
    const averaged = [];
    for (let k = 0; k < ref.length; k++) {
      const rk = ref[k];
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (let i = 0; i < aligned.length; i++) {
        const hit = projectForward(aligned[i], rk.x, rk.y, lastS[i]);
        if (!hit) continue;
        lastS[i] = hit.s;
        sx += hit.x;
        sy += hit.y;
        n += 1;
      }
      if (!n) {
        averaged.push(rk);
        continue;
      }
      const x = sx / n;
      const y = sy / n;
      const ll = frame.ll(x, y);
      averaged.push({ x, y, lat: ll.lat, lon: ll.lon, t: rk.t });
    }
    ref = rebuildPathS(averaged);
  }
  return { pts: ref, length: ref.length ? ref[ref.length - 1].s : 0, frame };
}

function rebuildInFrame(path, frame) {
  const raw = path.pts.map((p) => ({ lat: p.lat, lon: p.lon, t: p.t }));
  return buildPathPts(raw, frame);
}

function pathToAxis(path) {
  const segs = [];
  for (let i = 1; i < path.pts.length; i++) {
    const a = path.pts[i - 1];
    const b = path.pts[i];
    segs.push({
      split: false,
      lat0: a.lat, lon0: a.lon, lat1: b.lat, lon1: b.lon,
      ele0: null, ele1: null,
      t0: a.t, t1: b.t,
      dist0: a.s, dist1: b.s,
      horiz0: a.s, horiz1: b.s
    });
  }
  return segs;
}

function projectSpeedPts(speedPts, mean, t0, endHit) {
  const frame = mean.frame;
  const out = [];
  let minS = 0;
  for (const p of speedPts) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    const [qx, qy] = frame.xy(p.lat, p.lon);
    const hit = projectForward(mean.pts, qx, qy, minS);
    if (!hit) continue;
    minS = hit.s;
    out.push({
      x: hit.s,
      y: p.y,
      speed: p.y,
      t: p.t,
      grade: Number.isFinite(p.grade) ? p.grade : null
    });
  }
  if (!out.length) return out;
  if (out[0].x > 1e-6 && Number.isFinite(t0)) {
    // First real sample is after the gate; hold that speed — do not extrapolate
    // backwards (rising early speed would invent negative values).
    out.unshift({
      x: 0,
      y: out[0].y,
      speed: out[0].speed,
      t: t0,
      grade: out[0].grade
    });
  }
  if (endHit && Number.isFinite(endHit.lat) && Number.isFinite(endHit.lon)) {
    const [qx, qy] = frame.xy(endHit.lat, endHit.lon);
    const hit = projectForward(mean.pts, qx, qy, minS);
    if (hit && (!out.length || hit.s > out[out.length - 1].x + 1e-6)) {
      const last = out[out.length - 1];
      out.push({
        x: hit.s,
        y: last ? last.y : 0,
        speed: last ? last.speed : 0,
        t: Number.isFinite(endHit.t) ? endHit.t : (last ? last.t : t0),
        grade: last ? last.grade : null
      });
    }
  }
  return out;
}

function segmentHit(ax, ay, bx, by, cx, cy, dx, dy) {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den === 0) return null;
  const t = ((cx - ax) * sy - (cy - ay) * sx) / den;
  const u = ((cx - ax) * ry - (cy - ay) * rx) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return t;
}

function crossings(axis, line) {
  const lat0 = (line.a.lat + line.b.lat) / 2;
  const cos0 = Math.cos(lat0 * Math.PI / 180);
  const xy = (lat, lon) => [
    lon * Math.PI / 180 * R_EARTH * cos0,
    lat * Math.PI / 180 * R_EARTH
  ];
  const c = xy(line.a.lat, line.a.lon);
  const d = xy(line.b.lat, line.b.lon);
  const hits = [];
  for (const seg of axis) {
    const a = xy(seg.lat0, seg.lon0);
    const b = xy(seg.lat1, seg.lon1);
    const t = segmentHit(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1]);
    if (t == null) continue;
    hits.push(seg.dist0 + t * (seg.dist1 - seg.dist0));
  }
  hits.sort((a, b) => a - b);
  return hits;
}

function sectionsOf(axis) {
  if (!gates.start || !gates.end || !axis.length) return [];
  const marks = [
    ...crossings(axis, gates.start).map((dist) => ({ dist, kind: "start" })),
    ...crossings(axis, gates.end).map((dist) => ({ dist, kind: "end" }))
  ];
  marks.sort((a, b) => a.dist - b.dist || (a.kind === "start" ? -1 : 1));
  const laps = [];
  let start = null;
  for (const mark of marks) {
    if (mark.kind === "start") {
      if (start == null) start = mark.dist;
    } else if (start != null && mark.dist > start) {
      laps.push({ start, end: mark.dist });
      start = null;
    }
  }
  return laps;
}

function clipPts(pts, from, to) {
  const out = [];
  for (const p of pts) {
    if (!p) {
      if (out.length && out[out.length - 1] !== null) out.push(null);
      continue;
    }
    if (p.dist > from && p.dist <= to) out.push(p);
  }
  while (out.length && out[out.length - 1] === null) out.pop();
  while (out.length && out[0] === null) out.shift();
  return out;
}

function clipRuns(runs, from, to) {
  const out = [];
  for (const run of runs) {
    const kept = run.filter((p) => p.dist > from && p.dist <= to);
    if (kept.length >= 2) out.push(kept);
  }
  return out;
}

function syncLineButtons() {
  const start = document.getElementById("draw-start");
  const end = document.getElementById("draw-end");
  start.classList.toggle("armed", drawMode === "start");
  end.classList.toggle("armed", drawMode === "end");
  start.textContent = drawMode === "start" ? "Drawing start line" : (gates.start ? "Redraw start line" : "Draw start line");
  end.textContent = drawMode === "end" ? "Drawing end line" : (gates.end ? "Redraw end line" : "Draw end line");
  const map = document.querySelector("#map .map-inset");
  if (map) map.style.cursor = drawMode ? "crosshair" : "";
}

function finitePts(pts) {
  return pts.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
}

function medianOf(nums) {
  if (!nums.length) return NaN;
  const a = nums.slice().sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function stepMedian(pts) {
  const xs = finitePts(pts).map((p) => p.x).sort((a, b) => a - b);
  const steps = [];
  for (let i = 1; i < xs.length; i++) {
    const d = xs[i] - xs[i - 1];
    if (d > 0) steps.push(d);
  }
  return medianOf(steps);
}

function lerp(a, b, u) {
  return a + (b - a) * u;
}

function sampleAtX(pts, x, t0) {
  const list = finitePts(pts);
  if (!list.length) return null;
  const withExtra = (base, a, b, u) => {
    const speedA = Number.isFinite(a.speed) ? a.speed : a.y;
    const speedB = Number.isFinite(b.speed) ? b.speed : b.y;
    if (Number.isFinite(speedA) && Number.isFinite(speedB)) base.speed = lerp(speedA, speedB, u);
    else if (Number.isFinite(speedA)) base.speed = speedA;
    else if (Number.isFinite(speedB)) base.speed = speedB;
    if (Number.isFinite(a.grade) && Number.isFinite(b.grade)) base.grade = lerp(a.grade, b.grade, u);
    else if (Number.isFinite(a.grade)) base.grade = a.grade;
    else if (Number.isFinite(b.grade)) base.grade = b.grade;
    else base.grade = null;
    return base;
  };
  if (x <= list[0].x) {
    const p = list[0];
    const u = p.x > 0 ? Math.max(0, Math.min(1, x / p.x)) : 0;
    const t = Number.isFinite(t0) && Number.isFinite(p.t) ? lerp(t0, p.t, u) : p.t;
    return withExtra({ x, y: p.y, t }, p, p, 0);
  }
  const last = list[list.length - 1];
  if (x >= last.x) return withExtra({ x: last.x, y: last.y, t: last.t }, last, last, 0);
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1];
    const b = list[i];
    if (x > b.x) continue;
    const span = b.x - a.x;
    const u = span > 0 ? (x - a.x) / span : 0;
    return withExtra({
      x,
      y: lerp(a.y, b.y, u),
      t: Number.isFinite(a.t) && Number.isFinite(b.t) ? lerp(a.t, b.t, u) : a.t
    }, a, b, u);
  }
  return null;
}

function densifySeries(seriesList) {
  let delta = Infinity;
  for (const s of seriesList) {
    const step = stepMedian(s.pts);
    if (step > 0 && step < delta) delta = step;
  }
  if (!(delta > 0) || !(delta < Infinity)) return;
  for (const s of seriesList) {
    const list = finitePts(s.pts);
    if (!list.length) continue;
    const end = list[list.length - 1].x;
    if (!(end > 0)) {
      const p0 = { ...list[0] };
      if (!Number.isFinite(p0.speed)) p0.speed = p0.y;
      s.pts = [p0];
      continue;
    }
    // Keep native sample x (real window speeds) AND fill a shared grid —
    // a pure grid alone lerps away under-threshold vertices tip still needs.
    const native = new Map();
    for (const p of list) native.set(p.x, p);
    const xs = new Set([0, end]);
    const n = Math.floor(end / delta);
    for (let i = 0; i <= n; i++) xs.add(i * delta);
    for (const p of list) xs.add(p.x);
    const sorted = [...xs].sort((a, b) => a - b);
    const out = [];
    let prevX = -Infinity;
    for (const x of sorted) {
      if (x - prevX < delta * 1e-9 && out.length) continue;
      prevX = x;
      let p;
      if (native.has(x)) {
        p = { ...native.get(x), x };
        if (!Number.isFinite(p.speed)) p.speed = p.y;
      } else {
        p = sampleAtX(list, x, s.t0);
        if (!p) continue;
        if (!Number.isFinite(p.speed)) p.speed = p.y;
        p.x = x;
      }
      out.push(p);
    }
    s.pts = out;
  }
}

function niceStep(span, count) {
  if (!(span > 0)) return 1;
  const raw = span / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  const f = n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10;
  return f * pow;
}

function formatNumber(v, step) {
  const a = Math.abs(step);
  const d = a >= 1 ? 0 : a >= 0.1 ? 1 : 2;
  return v.toFixed(d);
}

function formatDistance(m) {
  const a = Math.abs(m);
  if (a >= 1000) return formatNumber(m / 1000, a >= 10000 ? 1 : 0.1) + " km";
  if (a >= 100) return formatNumber(m, 1) + " m";
  return formatNumber(m, 0.1) + " m";
}

function formatSpeed(kmh) {
  return formatNumber(kmh, 0.1);
}

function formatElapsed(ms) {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return s.toFixed(1) + " s";
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return m + ":" + rem.toFixed(1).padStart(4, "0");
}

function formatGrade(pct) {
  if (!Number.isFinite(pct)) return "grade —";
  const dir = document.getElementById("grade-dir").value === "up" ? "up" : "down";
  return formatNumber(pct, 0.1) + "% " + dir;
}

function formatGap(ms) {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return "+" + s.toFixed(1) + " s";
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return "+" + m + ":" + String(Math.floor(rem)).padStart(2, "0");
}

function plotYMode() {
  return document.getElementById("plot-y").value === "time" ? "time" : "speed";
}

function setTipLines(tip, x, y, lines, fill) {
  tip.replaceChildren();
  tip.setAttribute("x", String(x));
  tip.setAttribute("y", String(y));
  tip.setAttribute("fill", fill);
  tip.setAttribute("visibility", "visible");
  for (let i = 0; i < lines.length; i++) {
    const span = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
    span.setAttribute("x", String(x));
    span.setAttribute("dy", i === 0 ? "0" : "1.15em");
    span.textContent = lines[i];
    tip.appendChild(span);
  }
}

function wheelStep(ev) {
  let dy = ev.deltaY;
  if (ev.deltaMode === 1) dy *= 16;
  else if (ev.deltaMode === 2) dy *= 100;
  if (!dy) return 0;
  return Math.max(-0.35, Math.min(0.35, dy * 0.0015));
}

function drawPanel(series, mapTracks, axis, origin) {
  const W = 920;
  const H = 280;
  const pad = { l: 78, r: 16, t: 16, b: 44 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const yMode = plotYMode();
  const plotSeries = series.map((s) => ({
    name: s.name,
    color: s.color,
    t0: s.t0,
    pts: finitePts(s.pts).map((p) => {
      const speed = Number.isFinite(p.speed) ? p.speed : p.y;
      const elapsedSec = Number.isFinite(s.t0) && Number.isFinite(p.t) ? (p.t - s.t0) / 1000 : NaN;
      return {
        x: p.x,
        y: yMode === "time" ? elapsedSec : speed,
        speed,
        t: p.t,
        grade: p.grade
      };
    })
  }));
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of plotSeries) {
    for (const p of s.pts) {
      if (p.x > xMax) xMax = p.x;
      if (p.y < yMin) yMin = p.y;
      if (p.y > yMax) yMax = p.y;
    }
  }
  const panel = document.createElement("section");
  panel.className = "panel";
  if (!Number.isFinite(yMin)) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "No speed samples. The window is longer than the track, or the track has no moving points.";
    panel.appendChild(p);
    createMap(mapTracks, axis);
    return panel;
  }
  if (yMin === yMax) {
    yMin -= 1;
    yMax += 1;
  }
  const yPad = (yMax - yMin) * 0.06;
  yMin -= yPad;
  yMax += yPad;
  const xMin = 0;
  if (!(xMax > xMin)) xMax = 1;
  const xSpan = xMax - xMin;
  const xScale = (x) => pad.l + (x - xMin) / xSpan * plotW;
  const yScale = (y) => pad.t + (yMax - y) / (yMax - yMin) * plotH;
  const xAt = (px) => xMin + ((px - pad.l) / plotW) * xSpan;
  const plotKey = [yMode, plotSeries.map((s) => s.name).join("\n"), xMin, xMax, yMin, yMax].join("\n");
  if (!plotView || plotView.key !== plotKey) plotView = null;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", plotView ? `${plotView.x} ${plotView.y} ${plotView.w} ${plotView.h}` : `0 0 ${W} ${H}`);
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.setAttribute("class", "plot");
  svg.setAttribute("role", "img");

  const xDiv = xSpan >= 1000 ? 1000 : 1;
  const xUnit = xDiv === 1000 ? "km" : "m";
  const xStep = niceStep(xSpan / xDiv, 6) * xDiv;
  const yStep = niceStep(yMax - yMin, 5);
  const xTicks = [];
  for (let x = Math.ceil(xMin / xStep) * xStep; x <= xMax + xStep * 0.01; x += xStep) xTicks.push(x);
  if (!xTicks.length || xTicks[0] - xMin > xStep * 0.25) xTicks.unshift(xMin);
  if (xMax - xTicks[xTicks.length - 1] > xStep * 0.25) xTicks.push(xMax);
  const grid = document.createElementNS("http://www.w3.org/2000/svg", "g");
  for (const x of xTicks) {
    const px = xScale(x);
    grid.appendChild(line(px, pad.t, px, pad.t + plotH, "#2e333c"));
    grid.appendChild(text(px, H - 22, formatNumber(x / xDiv, xStep / xDiv) + " " + xUnit, "middle", "#b7b2a8"));
  }
  for (let y = Math.ceil(yMin / yStep) * yStep; y <= yMax; y += yStep) {
    const py = yScale(y);
    if (py < pad.t - 1 || py > pad.t + plotH + 1) continue;
    grid.appendChild(line(pad.l, py, pad.l + plotW, py, "#2e333c"));
    grid.appendChild(text(pad.l - 8, py + 4, formatNumber(y, yStep), "end", "#b7b2a8"));
  }
  svg.appendChild(grid);
  svg.appendChild(line(pad.l, pad.t, pad.l, pad.t + plotH, "#c8c3b8"));
  svg.appendChild(line(pad.l, pad.t + plotH, pad.l + plotW, pad.t + plotH, "#c8c3b8"));
  svg.appendChild(text(pad.l + plotW / 2, H - 6, "Distance along middle path", "middle", "#b7b2a8"));
  const yMid = pad.t + plotH / 2;
  const yLabel = text(14, yMid, yMode === "time" ? "Time (s)" : "Speed (km/h)", "middle", "#b7b2a8");
  yLabel.setAttribute("transform", "rotate(-90 14 " + yMid + ")");
  svg.appendChild(yLabel);

  for (const s of plotSeries) {
    addStroke(svg, pathData(s.pts, (p) => (
      Number.isFinite(p.x) && Number.isFinite(p.y) ? [xScale(p.x), yScale(p.y)] : null
    )), { stroke: s.color, "stroke-width": "1.35" });
    addStroke(svg, markPathData(s.pts, s.t0, xScale, yScale), {
      stroke: markColor,
      "stroke-width": "2.7"
    });
  }

  const hover = line(0, pad.t, 0, pad.t + plotH, "#f3f0e8");
  hover.setAttribute("visibility", "hidden");
  svg.appendChild(hover);
  const hitDot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  hitDot.setAttribute("r", "4.5");
  hitDot.setAttribute("stroke", "#121418");
  hitDot.setAttribute("stroke-width", "1.5");
  hitDot.setAttribute("visibility", "hidden");
  svg.appendChild(hitDot);
  const tip = text(0, 0, "", "start", "#f3f0e8");
  tip.setAttribute("visibility", "hidden");
  tip.setAttribute("font-size", "12");
  tip.setAttribute("font-weight", "650");
  tip.setAttribute("paint-order", "stroke");
  tip.setAttribute("stroke", "#121418");
  tip.setAttribute("stroke-width", "3");
  svg.appendChild(tip);
  const map = createMap(mapTracks, axis);
  const fullView = () => {
    plotView = null;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  };
  const fitPlotDistance = () => {
    if (!mapApi || !axis.length) return;
    const v = plotView || { x: 0, w: W };
    const left = Math.max(pad.l, v.x);
    const right = Math.min(pad.l + plotW, v.x + v.w);
    if (!(right > left)) return;
    const toDist = (px) => xMin + (px - pad.l) / plotW * xSpan;
    mapApi.fitSpan(origin + toDist(left), origin + toDist(right));
  };
  const zoomMapAt = (clientX) => {
    if (!mapApi || !axis.length) return;
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = 0;
    const px = pt.matrixTransform(ctm.inverse()).x;
    if (px < pad.l || px > pad.l + plotW) return;
    const x = Math.max(0, Math.min(xSpan, xAt(px)));
    const v = plotView || { w: W };
    if (v.w < W - 1) {
      fitPlotDistance();
      return;
    }
    const half = Math.min(150, xSpan / 2);
    const a = origin + Math.max(0, x - half);
    const b = origin + Math.min(xSpan, x + half);
    if (b > a) mapApi.fitSpan(a, b);
  };
  const setPlotView = (v) => {
    const aspect = W / H;
    let w = Math.min(W, Math.max(W / 500, v.w));
    let h = w / aspect;
    if (w >= W - 0.5) {
      fullView();
      return;
    }
    let x = Math.max(0, Math.min(v.x, W - w));
    let y = Math.max(0, Math.min(v.y, H - h));
    plotView = { key: plotKey, x, y, w, h };
    svg.setAttribute("viewBox", `${x} ${y} ${w} ${h}`);
  };
  let drag = null;
  svg.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const pt = svg.createSVGPoint();
    pt.x = ev.clientX;
    pt.y = ev.clientY;
    const p = pt.matrixTransform(ctm.inverse());
    const v = plotView || { x: 0, y: 0, w: W, h: H };
    const step = wheelStep(ev);
    if (!step) return;
    const nw = v.w * Math.exp(step);
    const kx = (p.x - v.x) / v.w;
    const ky = (p.y - v.y) / v.h;
    setPlotView({ x: p.x - kx * nw, y: p.y - ky * (nw * H / W), w: nw });
  }, { passive: false });
  svg.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    svg.setPointerCapture(ev.pointerId);
    const v = plotView || { x: 0, y: 0, w: W, h: H };
    drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, vx: v.x, vy: v.y, vw: v.w, vh: v.h, moved: false };
    svg.classList.add("dragging");
  });
  svg.addEventListener("pointermove", (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const mdx = ev.clientX - drag.x;
    const mdy = ev.clientY - drag.y;
    if (mdx * mdx + mdy * mdy < 16) return;
    drag.moved = true;
    const rect = svg.getBoundingClientRect();
    const dx = mdx * (drag.vw / rect.width);
    const dy = mdy * (drag.vh / rect.height);
    setPlotView({ x: drag.vx - dx, y: drag.vy - dy, w: drag.vw });
  });
  let dragged = false;
  const endDrag = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    dragged = drag.moved;
    drag = null;
    svg.classList.remove("dragging");
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
  svg.addEventListener("click", (ev) => {
    if (dragged || ev.detail !== 1) return;
    zoomMapAt(ev.clientX);
  });
  svg.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    fullView();
    fitPlotDistance();
  });
  svg.addEventListener("mousemove", (ev) => {
    if (drag) return;
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const cursor = svg.createSVGPoint();
    cursor.x = ev.clientX;
    cursor.y = ev.clientY;
    const pSvg = cursor.matrixTransform(ctm.inverse());
    const px = pSvg.x;
    const py = pSvg.y;
    if (px < pad.l || px > pad.l + plotW) {
      hover.setAttribute("visibility", "hidden");
      hitDot.setAttribute("visibility", "hidden");
      tip.setAttribute("visibility", "hidden");
      map.setCursor(null);
      return;
    }
    const x = xAt(px);
    hover.setAttribute("x1", String(px));
    hover.setAttribute("x2", String(px));
    hover.setAttribute("visibility", "visible");
    map.setCursor(origin + x);
    const samples = [];
    let hot = -1;
    let hotDy = Infinity;
    for (const s of plotSeries) {
      if (!Number.isFinite(s.t0)) continue;
      const best = sampleAtX(s.pts, x, s.t0);
      if (!best || !Number.isFinite(best.y) || !Number.isFinite(best.t)) continue;
      const elapsed = best.t - s.t0;
      if (!(elapsed >= 0)) continue;
      const dy = Math.abs(yScale(best.y) - py);
      const i = samples.length;
      samples.push({ s, best, elapsed });
      if (dy < hotDy) {
        hotDy = dy;
        hot = i;
      }
    }
    if (hot >= 0) {
      let bestElapsed = Infinity;
      for (const row of samples) {
        if (row.elapsed < bestElapsed) bestElapsed = row.elapsed;
      }
      const hit = samples[hot];
      const tx = xScale(hit.best.x);
      const ty = yScale(hit.best.y);
      hitDot.setAttribute("cx", String(tx));
      hitDot.setAttribute("cy", String(ty));
      hitDot.setAttribute("fill", hit.s.color);
      hitDot.setAttribute("visibility", "visible");
      const speedKmh = tipSpeed(hit.best);
      const marked = passesCheck(speedKmh, hit.best.grade);
      const lines = yMode === "time"
        ? [
            hit.s.name,
            formatElapsed(hit.elapsed),
            formatSpeed(speedKmh) + " km/h",
            formatGrade(hit.best.grade),
            marked ? "marked" : "not marked",
            formatGap(hit.elapsed - bestElapsed)
          ]
        : [
            hit.s.name,
            formatSpeed(speedKmh) + " km/h",
            formatGrade(hit.best.grade),
            marked ? "marked" : "not marked",
            formatGap(hit.elapsed - bestElapsed)
          ];
      const tipBlock = (lines.length - 1) * 14;
      let tipY = ty - tipBlock / 2;
      tipY = Math.max(pad.t + 10, Math.min(tipY, pad.t + plotH - 4));
      const tipX = tx + 10 > pad.l + plotW - 120 ? tx - 10 : tx + 10;
      tip.setAttribute("text-anchor", tipX < tx ? "end" : "start");
      setTipLines(tip, tipX, tipY, lines, hit.s.color);
    } else {
      hitDot.setAttribute("visibility", "hidden");
      tip.setAttribute("visibility", "hidden");
    }
  });
  svg.addEventListener("mouseleave", () => {
    hover.setAttribute("visibility", "hidden");
    hitDot.setAttribute("visibility", "hidden");
    tip.setAttribute("visibility", "hidden");
    map.setCursor(null);
  });
  panel.appendChild(svg);
  return panel;
}

function mercX(lon) {
  return (lon + 180) / 360;
}

function mercY(lat) {
  const s = Math.sin(lat * Math.PI / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

function trackBounds(tracks) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const track of tracks) {
    for (const seg of track.segs) {
      for (const p of seg) {
        const x = mercX(p.lon);
        const y = mercY(p.lat);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, maxX, minY, maxY };
}

function fitMapView(tracks, width, height) {
  const TILE = 256;
  const pad = 24;
  const b = trackBounds(tracks);
  if (!Number.isFinite(b.minX)) return { z: 14, cx: 0, cy: 0 };
  const spanX = b.maxX - b.minX;
  const spanY = b.maxY - b.minY;
  const innerW = Math.max(1, width - 2 * pad);
  const innerH = Math.max(1, height - 2 * pad);
  const zX = spanX > 0 ? Math.log2(innerW / (spanX * TILE)) : MAP_MAX_Z;
  const zY = spanY > 0 ? Math.log2(innerH / (spanY * TILE)) : MAP_MAX_Z;
  const z = Math.max(0, Math.min(MAP_MAX_Z, Math.min(zX, zY)));
  return { z, cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2 };
}

function chainageLatLon(axis, dist) {
  const first = axis[0];
  if (dist <= first.dist0) return { lat: first.lat0, lon: first.lon0 };
  const last = axis[axis.length - 1];
  if (dist >= last.dist1) return { lat: last.lat1, lon: last.lon1 };
  for (const seg of axis) {
    if (dist < seg.dist0 || dist > seg.dist1) continue;
    const span = seg.dist1 - seg.dist0;
    const t = span > 0 ? (dist - seg.dist0) / span : 0;
    return {
      lat: seg.lat0 + t * (seg.lat1 - seg.lat0),
      lon: seg.lon0 + t * (seg.lon1 - seg.lon0)
    };
  }
  return { lat: last.lat1, lon: last.lon1 };
}

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildGpx(exp) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="speedcheck" xmlns="' + GPX_NS + '">',
    "<trk>",
    "<name>" + xmlEscape(exp.name) + "</name>"
  ];
  for (const seg of exp.trksegs) {
    lines.push("<trkseg>");
    for (const p of seg) {
      lines.push('<trkpt lat="' + p.lat + '" lon="' + p.lon + '">');
      if (p.ele != null) lines.push("<ele>" + p.ele + "</ele>");
      lines.push("<time>" + p.time + "</time>");
      lines.push("</trkpt>");
    }
    lines.push("</trkseg>");
  }
  lines.push("</trk>", "</gpx>", "");
  return lines.join("\n");
}

function createMap(tracks, axis) {
  const slot = document.getElementById("map");
  const TILE = 256;
  const key = tracks.map((track) => track.name).join("\n");
  const wrap = document.createElement("div");
  wrap.className = "map-inset";
  slot.replaceChildren(wrap);
  let W = Math.max(1, wrap.clientWidth);
  let H = Math.max(1, wrap.clientHeight);
  if (!mapView || mapView.key !== key) mapView = { key, ...fitMapView(tracks, W, H) };
  const view = mapView;
  const tiles = document.createElement("div");
  tiles.className = "tiles";
  wrap.appendChild(tiles);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Loaded tracks");
  wrap.appendChild(svg);
  const marker = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  marker.setAttribute("r", "7");
  marker.setAttribute("fill", "#fff");
  marker.setAttribute("stroke", "#111");
  marker.setAttribute("stroke-width", "2.5");
  marker.setAttribute("visibility", "hidden");
  const zoom = document.createElement("div");
  zoom.className = "map-zoom";
  for (const [label, step, title] of [["+", 0.5, "Zoom in"], ["−", -0.5, "Zoom out"], ["⌖", 0, "Fit tracks"]]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (step === 0) {
        const fit = fitMapView(tracks, W, H);
        view.z = fit.z;
        view.cx = fit.cx;
        view.cy = fit.cy;
      } else {
        view.z = Math.max(0, Math.min(MAP_MAX_Z, view.z + step));
      }
      paint();
    });
    zoom.appendChild(btn);
  }
  const baseBtn = document.createElement("button");
  baseBtn.type = "button";
  baseBtn.className = "base";
  baseBtn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  baseBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    mapBase = mapBase === "hybrid" ? "topo" : "hybrid";
    syncBase();
    paint();
  });
  zoom.appendChild(baseBtn);
  wrap.appendChild(zoom);
  const attr = document.createElement("div");
  attr.className = "map-attr";
  wrap.appendChild(attr);
  const syncBase = () => {
    const on = mapBase === "hybrid";
    baseBtn.textContent = on ? "Hybrid" : "Topo";
    baseBtn.title = on ? "Google hybrid. Click for the topo map." : "Topo map. Click for Google hybrid.";
    baseBtn.classList.toggle("on", on);
    attr.innerHTML = MAP_BASES[mapBase].attr;
  };
  syncBase();
  const imgs = new Map();
  let cursor = null;
  let draft = null;
  let anchor = null;
  if (drawMode) wrap.style.cursor = "crosshair";

  function pointerLatLon(ev) {
    readSize();
    const rect = wrap.getBoundingClientRect();
    const mx = ev.clientX - rect.left - (rect.width - W) / 2;
    const my = ev.clientY - rect.top - (rect.height - H) / 2;
    const scale = TILE * 2 ** view.z;
    const originX = view.cx * scale - W / 2;
    const originY = view.cy * scale - H / 2;
    const worldX = (originX + mx) / scale;
    const worldY = (originY + my) / scale;
    return {
      lon: worldX * 360 - 180,
      lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * worldY))) * 180 / Math.PI
    };
  }

  function placeMarker(originX, originY, scale) {
    if (!cursor) {
      marker.setAttribute("visibility", "hidden");
      return;
    }
    marker.setAttribute("cx", String(mercX(cursor.lon) * scale - originX));
    marker.setAttribute("cy", String(mercY(cursor.lat) * scale - originY));
    marker.setAttribute("visibility", "visible");
  }

  function readSize() {
    W = Math.max(1, wrap.clientWidth);
    H = Math.max(1, wrap.clientHeight);
  }

  function paint() {
    readSize();
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const scale = TILE * 2 ** view.z;
    const originX = view.cx * scale - W / 2;
    const originY = view.cy * scale - H / 2;
    const tz = Math.max(0, Math.min(MAP_TILE_Z, Math.floor(view.z)));
    const tilePx = TILE * 2 ** (view.z - tz);
    const n = 2 ** tz;
    const x0 = Math.floor(originX / tilePx);
    const y0 = Math.floor(originY / tilePx);
    const x1 = Math.floor((originX + W - 1) / tilePx);
    const y1 = Math.floor((originY + H - 1) / tilePx);
    const need = new Set();
    for (let tx = x0; tx <= x1; tx++) {
      for (let ty = y0; ty <= y1; ty++) {
        if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
        const id = mapBase + "/" + tz + "/" + tx + "/" + ty;
        need.add(id);
        let img = imgs.get(id);
        if (!img) {
          img = document.createElement("img");
          img.alt = "";
          img.draggable = false;
          img.src = MAP_BASES[mapBase].src(tz, tx, ty);
          tiles.appendChild(img);
          imgs.set(id, img);
        }
        img.style.left = (tx * tilePx - originX) + "px";
        img.style.top = (ty * tilePx - originY) + "px";
        img.style.width = tilePx + "px";
        img.style.height = tilePx + "px";
      }
    }
    for (const [id, img] of imgs) {
      if (need.has(id)) continue;
      img.remove();
      imgs.delete(id);
    }
    svg.replaceChildren();
    const px = (lon) => mercX(lon) * scale - originX;
    const py = (lat) => mercY(lat) * scale - originY;
    // Mean path under tracks/marks so coloured GPS stays readable on top.
    if (axis.length) {
      const refPts = [{ lat: axis[0].lat0, lon: axis[0].lon0 }];
      for (const seg of axis) refPts.push({ lat: seg.lat1, lon: seg.lon1 });
      const refD = pathData(refPts, (p) => [px(p.lon), py(p.lat)]);
      addStroke(svg, refD, {
        stroke: "#111",
        "stroke-width": "2.6",
        "stroke-dasharray": "6 6",
        "stroke-linecap": "butt"
      });
      addStroke(svg, refD, {
        stroke: "#fff",
        "stroke-width": "2.6",
        "stroke-dasharray": "6 6",
        "stroke-dashoffset": "6",
        "stroke-linecap": "butt"
      });
    }
    for (const track of tracks) {
      for (const seg of track.segs) {
        if (seg.length < 2) continue;
        const d = pathData(seg, (p) => [px(p.lon), py(p.lat)]);
        for (const [stroke, width] of [["#fff", "3.5"], [track.color, "1.85"]]) {
          addStroke(svg, d, { stroke, "stroke-width": width });
        }
      }
      for (const run of track.mapRuns) {
        if (run.length < 2) continue;
        const d = pathData(run, (p) => [px(p.lon), py(p.lat)]);
        addStroke(svg, d, { stroke: MARK_HALO, "stroke-width": "6.5" });
        addStroke(svg, d, { stroke: markColor, "stroke-width": "4" });
      }
    }
    const strokeGate = (gate, color) => {
      if (!gate) return;
      addStroke(svg, pathData([gate.a, gate.b], (p) => [px(p.lon), py(p.lat)]), {
        stroke: color, "stroke-width": "2.5"
      });
    };
    strokeGate(gates.start, START_LINE);
    strokeGate(gates.end, END_LINE);
    strokeGate(draft, drawMode === "end" ? END_LINE : START_LINE);
    svg.appendChild(marker);
    placeMarker(originX, originY, scale);
  }

  wrap.addEventListener("dragstart", (ev) => ev.preventDefault());
  wrap.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    readSize();
    const rect = wrap.getBoundingClientRect();
    const mx = ev.clientX - rect.left - (rect.width - W) / 2;
    const my = ev.clientY - rect.top - (rect.height - H) / 2;
    const oldScale = TILE * 2 ** view.z;
    const worldX = (view.cx * oldScale - W / 2 + mx) / oldScale;
    const worldY = (view.cy * oldScale - H / 2 + my) / oldScale;
    const step = wheelStep(ev);
    if (!step) return;
    const nz = Math.max(0, Math.min(MAP_MAX_Z, view.z - step));
    if (nz === view.z) return;
    const newScale = TILE * 2 ** nz;
    view.z = nz;
    view.cx = worldX + (W / 2 - mx) / newScale;
    view.cy = worldY + (H / 2 - my) / newScale;
    paint();
  }, { passive: false });

  let drag = null;
  wrap.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    if (ev.target.closest(".map-zoom")) return;
    ev.preventDefault();
    if (drawMode) {
      const p = pointerLatLon(ev);
      if (!anchor) {
        anchor = p;
        draft = { a: p, b: p };
        paint();
        return;
      }
      if (!(hav(anchor.lat, anchor.lon, p.lat, p.lon) > 1)) return;
      gates[drawMode] = { a: anchor, b: p };
      anchor = null;
      draft = null;
      drawMode = null;
      syncLineButtons();
      draw();
      return;
    }
    wrap.setPointerCapture(ev.pointerId);
    drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, cx: view.cx, cy: view.cy };
    wrap.classList.add("dragging");
  });
  wrap.addEventListener("pointermove", (ev) => {
    if (anchor && drawMode) {
      draft.b = pointerLatLon(ev);
      paint();
      return;
    }
    if (!drag || ev.pointerId !== drag.id) return;
    const scale = TILE * 2 ** view.z;
    view.cx = drag.cx - (ev.clientX - drag.x) / scale;
    view.cy = drag.cy - (ev.clientY - drag.y) / scale;
    paint();
  });
  const endDrag = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    drag = null;
    wrap.classList.remove("dragging");
  };
  wrap.addEventListener("pointerup", endDrag);
  wrap.addEventListener("pointercancel", endDrag);
  new ResizeObserver(() => paint()).observe(wrap);

  paint();
  mapApi = {
    resize() {
      paint();
    },
    fit(track) {
      readSize();
      const next = fitMapView([track], W, H);
      view.z = next.z;
      view.cx = next.cx;
      view.cy = next.cy;
      paint();
    },
    cancelLine() {
      anchor = null;
      draft = null;
      paint();
    },
    fitSpan(d0, d1) {
      if (!axis.length || !(d1 > d0)) return;
      const pts = [];
      const push = (p) => {
        const last = pts[pts.length - 1];
        if (last && last.lat === p.lat && last.lon === p.lon) return;
        pts.push(p);
      };
      push(chainageLatLon(axis, d0));
      for (const seg of axis) {
        if (seg.dist0 >= d0 && seg.dist0 <= d1) push({ lat: seg.lat0, lon: seg.lon0 });
        if (seg.dist1 >= d0 && seg.dist1 <= d1) push({ lat: seg.lat1, lon: seg.lon1 });
      }
      push(chainageLatLon(axis, d1));
      readSize();
      const next = fitMapView([{ segs: [pts] }], W, H);
      view.z = next.z;
      view.cx = next.cx;
      view.cy = next.cy;
      paint();
    },
    fitFraction(a, b) {
      if (!axis.length) return false;
      const end = axis[axis.length - 1].dist1;
      if (!(end > 0)) return false;
      this.fitSpan(end * a, end * b);
      return true;
    }
  };
  return {
    el: wrap,
    setCursor(dist) {
      cursor = dist == null || !axis.length ? null : chainageLatLon(axis, dist);
      const scale = TILE * 2 ** view.z;
      placeMarker(view.cx * scale - W / 2, view.cy * scale - H / 2, scale);
    }
  };
}

function pathData(points, xy) {
  let d = "";
  let pen = false;
  for (const p of points) {
    const c = p && xy(p);
    if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) {
      pen = false;
      continue;
    }
    d += (pen ? "L" : "M") + c[0].toFixed(2) + " " + c[1].toFixed(2) + " ";
    pen = true;
  }
  return d;
}

function addStroke(parent, d, attrs) {
  if (!d) return;
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("stroke-linecap", "round");
  for (const key in attrs) path.setAttribute(key, attrs[key]);
  parent.appendChild(path);
}

function line(x1, y1, x2, y2, stroke) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "line");
  el.setAttribute("x1", x1);
  el.setAttribute("y1", y1);
  el.setAttribute("x2", x2);
  el.setAttribute("y2", y2);
  el.setAttribute("stroke", stroke);
  return el;
}

function text(x, y, value, anchor, fill) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "text");
  el.setAttribute("x", x);
  el.setAttribute("y", y);
  el.setAttribute("text-anchor", anchor);
  el.setAttribute("fill", fill);
  el.setAttribute("font-size", "11");
  el.setAttribute("font-family", "system-ui, sans-serif");
  el.textContent = value;
  return el;
}

function displayName(name) {
  return String(name || "").replace(/\.gpx$/i, "");
}

function lapLabel(name, lap, count) {
  const title = displayName(name);
  if (count > 1) return title + " Lap " + lap;
  return title;
}

function markedRuns(ride) {
  if (!ride.sections.length) return ride.mapRuns;
  const out = [];
  for (const section of ride.sections) out.push(...clipRuns(ride.mapRuns, section.start, section.end));
  return out;
}

function fillDownload(tracks) {
  const word = limits().above ? "fast" : "slow";
  document.getElementById("download-title").textContent = word === "fast" ? "Fast sections" : "Slow sections";
  slowExports.clear();
  let any = false;
  const gated = gates.start && gates.end;
  for (const ride of tracks) {
    const parts = ride.sections.length
      ? ride.sections.map((section, i) => ({ section, lap: i + 1, count: ride.sections.length }))
      : (gated ? [] : [{ section: null, lap: 0, count: 0 }]);
    for (const part of parts) {
      const runs = part.section
        ? clipRuns(ride.mapRuns, part.section.start, part.section.end)
        : ride.mapRuns;
      const trksegs = runs.map((run) => run.map((p) => ({
        lat: p.lat, lon: p.lon, ele: p.ele, time: p.time
      })));
      if (!trksegs.length) continue;
      any = true;
      const label = lapLabel(ride.name, part.lap, part.count);
      const base = label.replace(/\.gpx$/i, "").replace(/[\\/:*?"<>|]+/g, "_");
      slowExports.set(ride.key + ":" + part.lap, {
        trksegs,
        label,
        name: label + " " + word + " sections",
        filename: word + "_" + base + ".gpx"
      });
    }
  }
  document.getElementById("download").disabled = !any;
  const dialog = document.getElementById("download-dialog");
  if (dialog.open) dialog.close();
}

function saveGpx(exp) {
  const blob = new Blob([buildGpx(exp)], { type: "application/gpx+xml" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = exp.filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function openDownload() {
  const ready = [...slowExports.values()].filter((exp) => exp.trksegs.length);
  if (!ready.length) return;
  const list = document.getElementById("download-track");
  list.replaceChildren();
  for (const exp of ready) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = exp.label;
    button.addEventListener("click", () => {
      saveGpx(exp);
      document.getElementById("download-dialog").close();
    });
    list.appendChild(button);
  }
  document.getElementById("download-dialog").showModal();
}

function draw() {
  const lim = limits();
  markColor = lim.above ? FAST : SLOW;
  const legend = document.getElementById("legend");
  const panels = document.getElementById("panels");
  legend.replaceChildren();
  panels.replaceChildren();
  if (!rides.length) {
    fillDownload([]);
    document.getElementById("map").replaceChildren();
    mapApi = null;
    mapView = null;
    return;
  }
  const computed = rides.map((ride, i) => {
    const built = rideSeries(ride, lim.width, lim.grade, lim.speed, lim.above, lim.gradeAbove, lim.uphill);
    return {
      ride,
      key: String(i),
      name: ride.name,
      on: ride.on,
      color: COLORS[i % COLORS.length],
      segs: ride.segs,
      pts: built.pts,
      axis: built.axis,
      mapRuns: built.mapRuns
    };
  });
  const shown = computed.filter((ride) => ride.on);
  for (const ride of shown) ride.sections = sectionsOf(ride.axis);
  const withLaps = shown.filter((ride) => ride.sections.length);
  let series = [];
  let mean = null;
  if (withLaps.length) {
    const laps = [];
    for (const ride of withLaps) {
      const count = ride.sections.length;
      const colorAt = COLORS.indexOf(ride.color);
      ride.sections.forEach((section, i) => {
        const path = sectionPath(ride.axis, section.start, section.end);
        if (!path) return;
        const startHit = atDist(ride.axis, section.start);
        const endHit = atDist(ride.axis, section.end);
        laps.push({
          name: lapLabel(ride.name, i + 1, count),
          color: COLORS[(colorAt + i * 5) % COLORS.length],
          path,
          speedPts: clipPts(ride.pts, section.start, section.end),
          t0: startHit ? startHit.t : null,
          endHit
        });
      });
    }
    mean = meanPathB(laps.map((lap) => lap.path), 200, 2);
    if (mean) {
      for (const lap of laps) {
        series.push({
          name: lap.name,
          color: lap.color,
          pts: projectSpeedPts(lap.speedPts, mean, lap.t0, lap.endHit),
          t0: lap.t0
        });
      }
      densifySeries(series);
    }
  }
  fillDownload(shown);
  for (const ride of computed) {
    const label = document.createElement("label");
    if (!ride.on) label.classList.add("off");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = ride.on;
    box.addEventListener("change", () => {
      ride.ride.on = box.checked;
      draw();
    });
    const sw = document.createElement("i");
    sw.style.background = ride.color;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = displayName(ride.name);
    label.append(box, sw, name);
    label.dataset.tip = "Check to show this track. Click the name to frame it on the map.";
    label.addEventListener("click", (ev) => {
      if (ev.target === box) return;
      ev.preventDefault();
      if (mapApi) mapApi.fit({ segs: ride.segs });
    });
    if (ride.on && gates.start && gates.end && !ride.sections.length) {
      const missed = document.createElement("span");
      missed.className = "rmse";
      missed.textContent = "not crossed";
      label.append(missed);
    } else if (ride.on && ride.sections.length > 1) {
      const laps = document.createElement("span");
      laps.className = "rmse";
      laps.textContent = ride.sections.length + " laps";
      label.append(laps);
    }
    legend.appendChild(label);
  }
  if (!shown.length) {
    document.getElementById("map").replaceChildren();
    mapApi = null;
    const panel = document.createElement("section");
    panel.className = "panel";
    const note = document.createElement("p");
    note.className = "empty";
    note.textContent = "No files selected.";
    panel.appendChild(note);
    panels.appendChild(panel);
    return;
  }
  const mapTracks = shown.map((ride) => ({
    name: ride.name,
    color: ride.color,
    segs: ride.segs,
    mapRuns: markedRuns(ride)
  }));
  if (!withLaps.length) {
    createMap(mapTracks, []);
    const panel = document.createElement("section");
    panel.className = "panel";
    const note = document.createElement("p");
    note.className = "empty";
    note.textContent = gates.start && gates.end
      ? "No track is crossed by the start line and then the end line."
      : "Draw a start line and an end line across the tracks.";
    panel.appendChild(note);
    panels.appendChild(panel);
    return;
  }
  if (!mean || !series.length) {
    createMap(mapTracks, []);
    const panel = document.createElement("section");
    panel.className = "panel";
    const note = document.createElement("p");
    note.className = "empty";
    note.textContent = "Could not build a middle path from the crossed tracks.";
    panel.appendChild(note);
    panels.appendChild(panel);
    return;
  }
  panels.appendChild(drawPanel(series, mapTracks, pathToAxis(mean), 0));
}

document.getElementById("draw-start").addEventListener("click", () => {
  drawMode = drawMode === "start" ? null : "start";
  if (mapApi) mapApi.cancelLine();
  syncLineButtons();
});
document.getElementById("draw-end").addEventListener("click", () => {
  drawMode = drawMode === "end" ? null : "end";
  if (mapApi) mapApi.cancelLine();
  syncLineButtons();
});

document.getElementById("ui-toggle").addEventListener("click", () => {
  document.body.classList.toggle("ui-off");
  document.getElementById("ui-toggle").textContent = document.body.classList.contains("ui-off") ? "Show UI" : "Hide UI";
});

document.getElementById("download").addEventListener("click", openDownload);
document.getElementById("download-close").addEventListener("click", () => {
  document.getElementById("download-dialog").close();
});

const explainDialog = document.getElementById("explain-dialog");
const explainCopy = document.getElementById("explain");
const explainDemoFrame = document.getElementById("explain-demo-frame");
const explainDemoImg = document.getElementById("explain-demo-img");
const explainDemoBtn = document.getElementById("explain-demo");
const DEMO_GIF = "demo_gif/desktop.gif";
function setExplainDemo(open) {
  explainCopy.hidden = open;
  if (open) {
    explainDemoImg.src = DEMO_GIF + "?t=" + Date.now();
    explainDemoFrame.hidden = false;
    explainDemoFrame.classList.remove("hidden");
    explainDemoBtn.textContent = "Hide demo";
  } else {
    explainDemoFrame.hidden = true;
    explainDemoFrame.classList.add("hidden");
    explainDemoImg.removeAttribute("src");
    explainDemoBtn.textContent = "Show demo";
  }
}
const SAMPLE_GPX = [
  "gpx_samples/Andi_28_3.gpx",
  "gpx_samples/Franz_28_4.gpx",
  "gpx_samples/Kay_Section_28_6.gpx",
  "gpx_samples/Mischa_Section_28_5.gpx",
  "gpx_samples/Sepp_28_2.gpx"
];
document.getElementById("download-samples").addEventListener("click", () => {
  for (const path of SAMPLE_GPX) {
    const a = document.createElement("a");
    a.href = path;
    a.download = path.slice(path.lastIndexOf("/") + 1);
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
});
document.getElementById("explain-open").addEventListener("click", () => {
  explainDialog.showModal();
});
document.getElementById("explain-close").addEventListener("click", () => {
  explainDialog.close();
});
explainDialog.addEventListener("close", () => {
  setExplainDemo(false);
});
explainDemoBtn.addEventListener("click", () => {
  setExplainDemo(explainDemoFrame.hidden);
});

const split = document.getElementById("split");
const topPane = document.querySelector(".top");
function splitLimits() {
  const room = window.innerHeight - split.offsetHeight;
  const min = Math.min(window.innerHeight * 0.25, room / 2);
  return { min, max: room - min };
}
function setSplit(px) {
  const lim = splitLimits();
  topPane.style.height = Math.max(lim.min, Math.min(lim.max, px)) + "px";
  if (mapApi) mapApi.resize();
}
split.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault();
  split.setPointerCapture(ev.pointerId);
  const startY = ev.clientY;
  const startH = topPane.getBoundingClientRect().height;
  const move = (e) => setSplit(startH + e.clientY - startY);
  const end = () => {
    split.removeEventListener("pointermove", move);
    split.removeEventListener("pointerup", end);
    split.removeEventListener("pointercancel", end);
  };
  split.addEventListener("pointermove", move);
  split.addEventListener("pointerup", end);
  split.addEventListener("pointercancel", end);
});
window.addEventListener("resize", () => {
  if (topPane.style.height) setSplit(topPane.getBoundingClientRect().height);
});

const helpTip = document.getElementById("help-tip");
function placeHelp(host) {
  const box = host.getBoundingClientRect();
  const margin = 8;
  let left = box.left;
  let top = box.bottom + 6;
  const tipBox = helpTip.getBoundingClientRect();
  if (left + tipBox.width > window.innerWidth - margin) left = window.innerWidth - margin - tipBox.width;
  if (left < margin) left = margin;
  if (top + tipBox.height > window.innerHeight - margin) top = box.top - 6 - tipBox.height;
  if (top < margin) top = margin;
  helpTip.style.left = left + "px";
  helpTip.style.top = top + "px";
}
document.addEventListener("mouseover", (ev) => {
  const host = ev.target.closest("[data-tip]");
  if (!host) {
    helpTip.classList.remove("on");
    return;
  }
  helpTip.textContent = host.dataset.tip;
  helpTip.classList.add("on");
  placeHelp(host);
});
document.addEventListener("scroll", () => helpTip.classList.remove("on"), true);

window.__sc = {
  latLonToClient(lat, lon) {
    const wrap = document.querySelector("#map .map-inset");
    if (!wrap || !mapView) return null;
    const W = Math.max(1, wrap.clientWidth);
    const H = Math.max(1, wrap.clientHeight);
    const TILE = 256;
    const scale = TILE * 2 ** mapView.z;
    const originX = mapView.cx * scale - W / 2;
    const originY = mapView.cy * scale - H / 2;
    const r = wrap.getBoundingClientRect();
    return {
      x: r.left + mercX(lon) * scale - originX,
      y: r.top + mercY(lat) * scale - originY
    };
  },
  fitMeanFraction(a, b) {
    return !!(mapApi && mapApi.fitFraction(a, b));
  }
};
