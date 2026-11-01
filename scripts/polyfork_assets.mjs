#!/usr/bin/env node
/**
 * Polyfork asset system: search, verified download/cache, and automatic story-cast resolution.
 *
 *   node scripts/polyfork_assets.mjs search <query> [--class character] [--kit <id>] [--limit 20]
 *   node scripts/polyfork_assets.mjs fetch <assetId...>          download + verify + pin (cache hit = no network)
 *   node scripts/polyfork_assets.mjs verify                      re-check every cached GLB against its pin
 *   node scripts/polyfork_assets.mjs legacy                      (re)download the 4 historical aliases (leo/sarah/emma/owner)
 *   node scripts/polyfork_assets.mjs cast <projectId> [--candidate file.json] [--allow-reuse] [--pin CHAR_ID=assetId ...]
 *        reads the story characters (live API, or a saved candidate JSON), picks the best Polyfork character
 *        for each one (role, gender, age, kit, uniqueness), downloads them and writes
 *        frontend/public/casts/<projectId>.json (consumed by the live stage and the video renderers).
 *
 * Files are cached in frontend/public/models/polyfork/ (git-ignored: the Polyfork licence forbids redistributing the
 * files themselves). What IS committed is config/polyfork-pins.json (id -> sha256), so every checkout re-downloads
 * the exact same bytes from https://polyfork.dev/cdn/<id>.glb (free, no account, no key).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CACHE_DIR = path.join(ROOT, "frontend/public/models/polyfork");
const CASTS_DIR = path.join(ROOT, "frontend/public/casts");
const PINS_FILE = path.join(ROOT, "config/polyfork-pins.json");
const API = "https://polyfork.dev/api";
const CDN = "https://polyfork.dev/cdn";
const NOUVEAU_API = process.env.NOUVEAU_API_URL || "http://127.0.0.1:8005";
const LICENSE = "https://polyfork.dev/licensing";

const REQUIRED_BONES = [
  "Hips", "Spine", "Spine1", "Spine2", "Neck", "Head",
  "LeftArm", "LeftForeArm", "LeftHand", "RightArm", "RightForeArm", "RightHand",
  "LeftUpLeg", "LeftLeg", "LeftFoot", "RightUpLeg", "RightLeg", "RightFoot",
];

/** Historical file names used by the case 32 / Herytstory showcases -> real Polyfork ids (verified by sha256). */
const LEGACY_ALIASES = {
  leo: "student-in-a-hoodie-7c8223",
  owner: "skate-shop-owner-137ca9",
  sarah: "front-desk-clerk-99f0c2",
  emma: "teen-player-37865e",
};

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(CASTS_DIR, { recursive: true });
fs.mkdirSync(path.dirname(PINS_FILE), { recursive: true });

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const loadPins = () => (fs.existsSync(PINS_FILE) ? JSON.parse(fs.readFileSync(PINS_FILE, "utf8")) : { license: LICENSE, assets: {} });
const savePins = (p) => fs.writeFileSync(PINS_FILE, JSON.stringify(p, null, 2) + "\n");

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

/** Parse the GLB JSON chunk and make sure the Mixamo bones the interaction solvers need are present. */
export function inspectGlb(buf) {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error("not a GLB (bad magic)");
  const len = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a) throw new Error("GLB first chunk is not JSON");
  const json = JSON.parse(buf.subarray(20, 20 + len).toString("utf8"));
  const names = new Set((json.nodes || []).map((n) => n.name));
  const missing = REQUIRED_BONES.filter((b) => !names.has(b));
  return { missing, skinned: (json.skins || []).length > 0, nodeCount: names.size };
}

export async function fetchAsset(id, { alias, repin = false } = {}) {
  const pins = loadPins();
  const file = path.join(CACHE_DIR, `${id}.glb`);
  let buf = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const pin = pins.assets[id];
  let source = "cache";
  if (buf && pin && sha256(buf) !== pin.sha256) {
    console.warn(`[polyfork] ${id}: cached file does not match its pin, re-downloading`);
    buf = null;
  }
  if (!buf) {
    const res = await fetch(`${CDN}/${id}.glb`);
    if (!res.ok) throw new Error(`${id}: HTTP ${res.status} on ${CDN}/${id}.glb`);
    buf = Buffer.from(await res.arrayBuffer());
    source = "download";
  }
  const hash = sha256(buf);
  if (pin && pin.sha256 !== hash && !repin) {
    throw new Error(`${id}: sha256 differs from pin (${hash} != ${pin.sha256}). Use --repin if the upstream asset legitimately changed.`);
  }
  const info = inspectGlb(buf);
  if (info.missing.length) throw new Error(`${id}: incompatible rig, missing bones ${info.missing.join(", ")}`);
  fs.writeFileSync(file, buf);
  if (alias) fs.writeFileSync(path.join(CACHE_DIR, `${alias}.glb`), buf);

  if (!pin || pin.sha256 !== hash) {
    let meta = {};
    try {
      meta = await getJson(`${API}/assets/${id}`);
    } catch {
      /* metadata is optional */
    }
    pins.assets[id] = {
      sha256: hash,
      bytes: buf.length,
      title: meta.title ?? pin?.title,
      class: meta.class ?? pin?.class,
      kit: meta.kit ?? pin?.kit,
      sizeM: meta.size_m ?? pin?.sizeM,
      triangles: meta.triangles ?? pin?.triangles,
      source: `${CDN}/${id}.glb`,
      page: `https://polyfork.dev/asset/${id}`,
    };
    savePins(pins);
  }
  return { id, file, source, sha256: hash, bytes: buf.length };
}

// ------------------------------------------------------------------ search

async function searchAssets(q, { cls = "character", kit, limit = 20 } = {}) {
  const params = new URLSearchParams({ q, per_page: String(Math.min(100, limit)) });
  if (cls) params.set("class", cls);
  if (kit) params.set("kit", kit);
  const data = await getJson(`${API}/assets?${params}`);
  return data.assets || [];
}

// ------------------------------------------------------------------ cast resolution

/** Role rules: first matching rule (tested on id+name, then on the appearance text) gives the search queries. */
const ROLE_RULES = [
  { role: "security", re: /s[eé]curit|guard|police|officer|agent|medic|garde/i, queries: ["guard", "security", "officer", "patrol"], avoid: /\b(zombie|ghoul|skeleton|costume)\b/i },
  {
    role: "principal",
    re: /proviseur|directeur|directrice|principal|headmaster|judge|manager|boss/i,
    queries: ["professor", "salaryman", "pit boss", "suit", "manager"],
    avoid: /\b(construction|site manager|builder|hard hat|hi-vis|high-vis|hi vis|worker|welder|plumber|farmer)\b/i,
  },
  { role: "teacher", re: /professeur|enseignant|teacher|prof\b|instructor/i, queries: ["teacher", "professor", "lecturer"] },
  { role: "student", re: /[eé]tudiant|[eé]tudiante|lyc[eé]en|[eé]l[eè]ve|student|pupil|teen|soeur|s[oœ]ur|sister|jason/i, queries: ["student", "pupil", "teen", "graduate"], femaleQueries: ["pupil girl", "girl"] },
  { role: "parent", re: /m[eè]re|p[eè]re|parent|mother|father/i, queries: ["parent", "adult", "neighbour"] },
];
const FALLBACK_QUERIES = ["adult", "person", "visitor"];

const FEMALE = /\b(woman|girl|she|her|lady|female|waitress|actress|mother|nurse|hostess|attendant)\b/i;
const MALE = /\b(man|boy|he|his|male|gentleman|father|waiter|guy)\b/i;

function pickRole(ch) {
  const head = `${ch.id} ${ch.name}`;
  const body = `${ch.appearance ?? ""} ${ch.avatar?.referenceResourceId ?? ""}`;
  for (const text of [head, body]) for (const rule of ROLE_RULES) if (rule.re.test(text)) return rule;
  return { role: "generic", queries: FALLBACK_QUERIES };
}

function ageOf(ch) {
  const m = String(ch.look?.ageRange ?? "").match(/\d+/g);
  if (!m) return null;
  const nums = m.map(Number);
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

async function scoreCandidates(ch, rule, used, allowReuse) {
  const gender = ch.look?.gender;
  const age = ageOf(ch);
  const queries = gender === "female" && rule.femaleQueries ? [...rule.femaleQueries, ...rule.queries] : rule.queries;
  const pool = new Map();
  for (const [qi, q] of queries.entries()) {
    let results = [];
    try {
      results = await searchAssets(q, { cls: "character", limit: 12 });
    } catch (e) {
      console.warn(`[polyfork] search "${q}" failed: ${e.message}`);
    }
    results.forEach((a, ri) => {
      const base = 3 / (1 + ri) + (queries.length - qi) * 0.4;
      const prev = pool.get(a.id);
      if (!prev || prev.base < base) pool.set(a.id, { a, base });
    });
  }
  const ranked = [...pool.values()].sort((x, y) => y.base - x.base).slice(0, 8);
  const scored = [];
  for (const { a, base } of ranked) {
    let detail = a;
    try {
      detail = await getJson(`${API}/assets/${a.id}`);
    } catch {
      /* use list row */
    }
    const text = `${detail.title ?? a.title} ${detail.description ?? ""}`;
    let score = base;
    const reasons = [`query-rank ${base.toFixed(2)}`];
    if (/school|university|research-lab/.test(detail.kit ?? "")) {
      score += 0.5;
      reasons.push("school-like kit");
    }
    if (gender === "female") {
      if (FEMALE.test(text) && !MALE.test(text)) { score += 1.2; reasons.push("gender ok"); }
      else if (MALE.test(text) && !FEMALE.test(text)) { score -= 1.5; reasons.push("gender mismatch"); }
    } else if (gender === "male") {
      if (MALE.test(text) && !FEMALE.test(text)) { score += 1.2; reasons.push("gender ok"); }
      else if (FEMALE.test(text) && !MALE.test(text)) { score -= 1.5; reasons.push("gender mismatch"); }
    }
    if (age != null) {
      const young = /\b(teen|student|pupil|young|kid|child|graduate)\b/i.test(text);
      const old = /\b(elderly|older|senior|grey|gray|veteran|retired)\b/i.test(text);
      if (age < 24 && young) { score += 0.8; reasons.push("age ok"); }
      if (age >= 40 && young) { score -= 1.0; reasons.push("too young"); }
      if (age >= 50 && old) { score += 0.6; reasons.push("age ok"); }
    }
    if (rule.avoid && rule.avoid.test(text)) { score -= 3; reasons.push("off-role (avoid list)"); }
    if ((detail.triangles ?? 0) > 6500) { score -= 0.3; reasons.push("heavy"); }
    if (used.has(a.id) && !allowReuse) { score -= 2.5; reasons.push("already used in this cast"); }
    scored.push({ id: a.id, title: detail.title ?? a.title, kit: detail.kit, sizeY: detail.size_m?.y, triangles: detail.triangles, score: Number(score.toFixed(2)), reasons });
  }
  return scored.sort((x, y) => y.score - x.score);
}

async function loadCandidate(projectId, candidateFile) {
  if (candidateFile) return JSON.parse(fs.readFileSync(candidateFile, "utf8"));
  const h = { "X-UI-Client": "reproduction" };
  const analyses = await getJson(`${NOUVEAU_API}/api/studio/v2/projects/${projectId}/analyses`, h);
  const job = analyses.analyses?.find((a) => a.status === "succeeded") || analyses.analyses?.[0];
  if (!job) throw new Error(`no analysis for project ${projectId}`);
  return getJson(`${NOUVEAU_API}/api/studio/v1/projects/${projectId}/preparations/${job.id}/result`, h);
}

async function buildCast(projectId, { candidateFile, allowReuse, pins = [] }) {
  const forced = Object.fromEntries(pins.map((p) => p.split("=")));
  const candidate = await loadCandidate(projectId, candidateFile);
  const chars = candidate.draft?.characters ?? [];
  if (!chars.length) throw new Error("candidate has no characters");
  const used = new Set();
  const cast = {};
  for (const ch of chars) {
    const rule = pickRole(ch);
    let ranked = await scoreCandidates(ch, rule, used, allowReuse);
    if (forced[ch.id]) {
      // Manual override (--pin CHAR_ID=assetId): always wins over the automatic ranking
      const f = forced[ch.id];
      ranked = [{ id: f, title: f, kit: undefined, sizeY: undefined, score: 99, reasons: ["manual pin"] }, ...ranked.filter((r) => r.id !== f)];
    }
    if (!ranked.length) throw new Error(`${ch.id}: no Polyfork character found for queries ${rule.queries.join(", ")}`);
    let chosen = null;
    for (const c of ranked) {
      try {
        const got = await fetchAsset(c.id);
        const meta = loadPins().assets[c.id] ?? {};
        chosen = { ...c, ...got, title: meta.title ?? c.title, kit: meta.kit ?? c.kit, sizeY: c.sizeY ?? meta.sizeM?.y };
        break;
      } catch (e) {
        console.warn(`[polyfork] ${ch.id}: skipping ${c.id} (${e.message})`);
      }
    }
    if (!chosen) throw new Error(`${ch.id}: no usable candidate (all failed rig/download checks)`);
    used.add(chosen.id);
    const targetH = Number(ch.heightMeters) || null;
    const rawScale = targetH && chosen.sizeY ? targetH / chosen.sizeY : 1;
    cast[ch.id] = {
      name: ch.name,
      role: rule.role,
      assetId: chosen.id,
      title: chosen.title,
      kit: chosen.kit,
      glb: `/models/polyfork/${chosen.id}.glb`,
      sha256: chosen.sha256,
      assetHeightM: chosen.sizeY ?? null,
      targetHeightM: targetH,
      scale: Number(Math.min(1.08, Math.max(0.92, rawScale)).toFixed(3)),
      score: chosen.score,
      reasons: chosen.reasons,
      alternatives: ranked.filter((r) => r.id !== chosen.id).slice(0, 3).map((r) => ({ id: r.id, title: r.title, score: r.score })),
    };
    console.log(`[cast] ${ch.id.padEnd(22)} -> ${chosen.id} (${chosen.title}) score=${chosen.score} [${chosen.source}]`);
  }
  const out = {
    projectId,
    candidateId: candidate.candidateId,
    generatedAt: new Date().toISOString(),
    license: LICENSE,
    characters: cast,
  };
  fs.writeFileSync(path.join(CASTS_DIR, `${projectId}.json`), JSON.stringify(out, null, 2) + "\n");
  return out;
}

// ------------------------------------------------------------------ CLI

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const nxt = argv[i + 1];
      if (nxt && !nxt.startsWith("--") && k === "pin") { (flags.pin ??= []).push(nxt); i++; }
      else if (nxt && !nxt.startsWith("--") && ["class", "kit", "limit", "candidate"].includes(k)) { flags[k] = nxt; i++; }
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  if (cmd === "search") {
    const rows = await searchAssets(pos.slice(1).join(" "), { cls: flags.class ?? "character", kit: flags.kit, limit: Number(flags.limit ?? 20) });
    for (const a of rows) console.log(`${a.id.padEnd(46)} ${String(a.title).padEnd(34)} ${String(a.kit ?? "").padEnd(30)} ${a.triangles ?? "?"} tris`);
    console.log(`${rows.length} result(s)`);
  } else if (cmd === "fetch") {
    for (const id of pos.slice(1)) {
      const r = await fetchAsset(id, { repin: Boolean(flags.repin) });
      console.log(`[fetch] ${r.id} ${r.source} ${r.bytes}B sha256=${r.sha256.slice(0, 12)}…`);
    }
  } else if (cmd === "legacy") {
    for (const [alias, id] of Object.entries(LEGACY_ALIASES)) {
      const r = await fetchAsset(id, { alias });
      console.log(`[legacy] ${alias}.glb <- ${id} (${r.source})`);
    }
  } else if (cmd === "verify") {
    const pins = loadPins();
    let bad = 0;
    for (const [id, p] of Object.entries(pins.assets)) {
      const f = path.join(CACHE_DIR, `${id}.glb`);
      if (!fs.existsSync(f)) { console.log(`MISSING ${id}`); bad++; continue; }
      const ok = sha256(fs.readFileSync(f)) === p.sha256;
      if (!ok) bad++;
      console.log(`${ok ? "OK     " : "CORRUPT"} ${id}`);
    }
    process.exit(bad ? 1 : 0);
  } else if (cmd === "cast") {
    const projectId = pos[1];
    if (!projectId) throw new Error("usage: cast <projectId> [--candidate file.json] [--allow-reuse]");
    const out = await buildCast(projectId, { candidateFile: flags.candidate, allowReuse: Boolean(flags["allow-reuse"]), pins: flags.pin ?? [] });
    console.log(`\nCast written: frontend/public/casts/${projectId}.json (${Object.keys(out.characters).length} characters)`);
  } else {
    console.log("commands: search | fetch | legacy | verify | cast  (see the header of this file)");
    process.exit(cmd ? 1 : 0);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`[polyfork] ${e.message}`);
    process.exit(1);
  });
}
