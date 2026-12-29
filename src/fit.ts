// Reads strength sets and heart rate out of an activity's original FIT file.
// Only the set, record (heart rate) and exercise title messages are decoded; everything else in the
// file, GPS positions included, is skipped and never leaves the Worker.

const FIT_EPOCH = 631065600; // seconds between the Unix and FIT epochs
const RECORD = 20, SET = 225, TITLE = 264;
const MAX_BYTES = 30_000_000;
const CATEGORIES = ["bench_press", "calf_raise", "cardio", "carry", "chop", "core", "crunch", "curl", "deadlift", "flye", "hip_raise", "hip_stability", "hip_swing", "hyperextension", "lateral_raise", "leg_curl", "leg_raise", "lunge", "olympic_lift", "plank", "plyo", "pull_up", "push_up", "row", "shoulder_press", "shoulder_stability", "shrug", "sit_up", "squat", "total_body", "triceps_extension", "warm_up", "run"];

type Field = { num: number; size: number; base: number };
type Definition = { global: number; little: boolean; fields: Field[]; skip: number };
type Message = Map<number, number[] | string>;

/** The FIT file inside Garmin's zip download, or the bytes themselves when they already are a FIT file. */
export async function unzipFit(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length > MAX_BYTES) throw new Error("The activity file is too large.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22 || view.getUint32(0, true) !== 0x04034b50) return bytes;
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error("The activity download is not a complete zip file.");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < count; i += 1) {
    const method = view.getUint16(at + 10, true), packed = view.getUint32(at + 20, true), size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (/\.fit$/i.test(name)) {
      if (size > MAX_BYTES) throw new Error("The activity file is too large.");
      const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const body = bytes.slice(from, from + packed);
      if (method === 0) return body;
      if (method !== 8) throw new Error("The activity file is compressed in an unknown way.");
      const out = new Response(body).body!.pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(out).arrayBuffer());
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  throw new Error("This activity has no FIT file, for example because it was entered by hand.");
}

const INVALID: Record<number, number> = { 0x00: 0xff, 0x02: 0xff, 0x0a: 0, 0x0d: 0xff, 0x84: 0xffff, 0x8b: 0, 0x86: 0xffffffff, 0x8c: 0 };

function decode(view: DataView, at: number, f: Field, little: boolean): number[] | string | null {
  if (f.base === 0x07) {
    const raw = new Uint8Array(view.buffer, view.byteOffset + at, f.size), stop = raw.indexOf(0);
    return new TextDecoder().decode(stop < 0 ? raw : raw.subarray(0, stop));
  }
  const width = [0x84, 0x8b].includes(f.base) ? 2 : [0x86, 0x8c].includes(f.base) ? 4 : f.base in INVALID ? 1 : 0;
  if (!width) return null;
  const out: number[] = [];
  for (let i = 0; i + width <= f.size; i += width) {
    const v = width === 1 ? view.getUint8(at + i) : width === 2 ? view.getUint16(at + i, little) : view.getUint32(at + i, little);
    if (v !== INVALID[f.base]) out.push(v);
  }
  return out;
}

/** Calls `on` for each set, record and exercise title message. */
function readFit(bytes: Uint8Array, on: (global: number, m: Message, time: number | null) => void): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let start = 0;
  while (start + 12 <= bytes.length) {
    const header = view.getUint8(start), stop = start + header + view.getUint32(start + 4, true);
    if (view.getUint32(start + 8, false) !== 0x2e464954 || stop > bytes.length) { if (start === 0) throw new Error("The activity file could not be read."); return; }
    const kinds = new Map<number, Definition>();
    let at = start + header, clock: number | null = null;
    while (at < stop) {
      const h = view.getUint8(at); at += 1;
      if (!(h & 0x80) && h & 0x40) {
        const little = view.getUint8(at + 1) === 0, global = view.getUint16(at + 2, little), n = view.getUint8(at + 4), fields: Field[] = [];
        at += 5;
        for (let i = 0; i < n; i += 1, at += 3) fields.push({ num: view.getUint8(at), size: view.getUint8(at + 1), base: view.getUint8(at + 2) });
        let skip = 0;
        if (h & 0x20) { const dev = view.getUint8(at); at += 1; for (let i = 0; i < dev; i += 1, at += 3) skip += view.getUint8(at + 1); }
        kinds.set(h & 0x0f, { global, little, fields, skip });
        continue;
      }
      const kind = kinds.get(h & 0x80 ? (h >> 5) & 3 : h & 0x0f);
      if (!kind) throw new Error("The activity file could not be read.");
      if (h & 0x80 && clock != null) { const s: number = h & 0x1f; clock += (s - (clock & 0x1f) + 32) & 0x1f; }
      const wanted = kind.global === RECORD || kind.global === SET || kind.global === TITLE, m: Message = new Map();
      for (const f of kind.fields) {
        if (at + f.size > bytes.length) return;
        if (f.num === 253 || (wanted && (kind.global !== RECORD || f.num === 3))) { const v = decode(view, at, f, kind.little); if (v != null) m.set(f.num, v); }
        at += f.size;
      }
      at += kind.skip;
      const stamp = m.get(253); if (Array.isArray(stamp) && stamp.length) clock = stamp[0];
      if (wanted) on(kind.global, m, clock);
    }
    start = stop + 2;
  }
}

const num = (m: Message, field: number): number | null => { const v = m.get(field); return Array.isArray(v) && v.length ? v[0] : null; };

export function strengthSession(bytes: Uint8Array) {
  const hr: [number, number][] = [], titles = new Map<string, string>();
  const raw: { from: number; secs: number; reps: number | null; kg: number | null; category: number | null; subtype: number | null; step: number | null }[] = [];
  readFit(bytes, (global, m, time) => {
    if (global === RECORD) { const v = num(m, 3); if (v != null && time != null) hr.push([time, v]); return; }
    if (global === TITLE) { const name = m.get(2); if (typeof name === "string" && name) titles.set(`${num(m, 0)}|${num(m, 1)}`, name); return; }
    if (num(m, 5) !== 1) return; // rests are worked out from the gaps between active sets
    const from = num(m, 6), ms = num(m, 0), weight = num(m, 4);
    if (from == null || ms == null) return;
    raw.push({ from, secs: ms / 1000, reps: num(m, 3), kg: weight == null || weight > 0xfff0 ? null : Math.round((weight / 16) * 4) / 4, category: num(m, 7), subtype: num(m, 8), step: num(m, 11) });
  });
  hr.sort((a, b) => a[0] - b[0]); raw.sort((a, b) => a.from - b.from);
  const zero = Math.min(hr[0]?.[0] ?? Infinity, raw[0]?.from ?? Infinity), round = (v: number) => Math.round(v);
  const within = (a: number, b: number) => hr.filter(([t]) => t >= a && t <= b).map(([, v]) => v);
  const near = (t: number) => { let best: [number, number] | null = null; for (const p of hr) if (Math.abs(p[0] - t) <= 15 && (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t))) best = p; return best ? best[1] : null; };
  const sets = raw.map((s, i) => {
    const end = s.from + s.secs, next = raw[i + 1], during = within(s.from, end), rest = next ? within(end, next.from) : [];
    return {
      set: i + 1, start_s: round(s.from - zero), work_s: round(s.secs), rest_after_s: next ? Math.max(0, round(next.from - end)) : null, reps: s.reps, kg: s.kg,
      category: s.category == null ? null : CATEGORIES[s.category] ?? (s.category === 65534 ? "unknown" : `category_${s.category}`), exercise_id: s.subtype,
      exercise_name: titles.get(`${s.category}|${s.subtype}`) ?? null, from_workout: s.step != null,
      hr_start: near(s.from), hr_avg: during.length ? round(during.reduce((a, b) => a + b, 0) / during.length) : null, hr_max: during.length ? Math.max(...during) : null,
      hr_end: near(end), hr_rest_low: rest.length ? Math.min(...rest) : null,
    };
  });
  const curve: [number, number][] = [];
  for (const [t, v] of hr) if (!curve.length || t - zero - curve[curve.length - 1][0] >= 10) curve.push([t - zero, v]);
  return { started_at: Number.isFinite(zero) ? new Date((zero + FIT_EPOCH) * 1000).toISOString() : null, sets, heart_rate: curve };
}
