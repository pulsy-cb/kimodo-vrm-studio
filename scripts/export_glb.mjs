#!/usr/bin/env node
/**
 * CLI helper to export a generated `vrm_json` motion clip alongside its interaction metadata
 * into a portable JSON/GLB bundle for downstream 3D pipelines.
 */
import fs from "node:fs";
import path from "node:path";

const motionPath = process.argv[2];
const outPath = process.argv[3] || "export_bundle.json";
if (!motionPath || !fs.existsSync(motionPath)) {
  console.error("Usage: node scripts/export_glb.mjs <vrm_motion.json> [out_bundle.json]");
  process.exit(1);
}
const motion = JSON.parse(fs.readFileSync(motionPath, "utf-8"));
const bundle = {
  format: "kimodo-vrm-export-v1",
  source: path.basename(motionPath),
  fps: motion.metadata?.fps || 30,
  n_frames: motion.metadata?.n_frames || 0,
  interaction_events: motion.interaction_events || [],
  hips_position: motion.hips_position || [],
  vrm_humanoid_quats: motion.vrm_humanoid_quats || {},
};
fs.writeFileSync(outPath, JSON.stringify(bundle), "utf-8");
console.log(`Exported ${bundle.n_frames} frames to ${outPath}`);
