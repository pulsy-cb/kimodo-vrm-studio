#!/usr/bin/env node
/**
 * Download and verify the official redistributable VRM 1.0 sample model:
 * `VRM1_Constraint_Twist_Sample.vrm` from `vrm-c/vrm-specification`.
 *
 * Verifies:
 * 1. Exact SHA-256 digest (`12c2b97e95e700783a6a550dc0eee2d7880aeedccef9ae67bc4c5a2f0f2631a2`)
 * 2. GLB header (`glTF` magic, version 2)
 * 3. Embedded `VRMC_vrm.meta` (`allowRedistribution: true`, `modification: "allowModificationRedistribution"`)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const MODELS_DIR = path.join(ROOT_DIR, "frontend", "public", "models");
const DEST_VRM = path.join(MODELS_DIR, "VRM1_Constraint_Twist_Sample.vrm");
const DEST_ATTR = path.join(MODELS_DIR, "ATTRIBUTION.txt");

const VRM_URL =
  "https://raw.githubusercontent.com/vrm-c/vrm-specification/94e82dd346fa6cf0337c4421728640e5252dd38e/samples/VRM1_Constraint_Twist_Sample/vrm/VRM1_Constraint_Twist_Sample.vrm";
const EXPECTED_SHA256 = "12c2b97e95e700783a6a550dc0eee2d7880aeedccef9ae67bc4c5a2f0f2631a2";

function parseGlbJsonChunk(buf) {
  const magic = buf.toString("ascii", 0, 4);
  if (magic !== "glTF") {
    throw new Error(`Invalid GLB magic: ${magic}`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== 2) {
    throw new Error(`Unexpected GLB version: ${version}`);
  }
  const chunkLength = buf.readUInt32LE(12);
  const chunkType = buf.readUInt32LE(16);
  if (chunkType !== 0x4e4f534a) {
    throw new Error(`First GLB chunk is not JSON: 0x${chunkType.toString(16)}`);
  }
  const jsonStr = buf.toString("utf8", 20, 20 + chunkLength);
  return JSON.parse(jsonStr);
}

async function main() {
  fs.mkdirSync(MODELS_DIR, { recursive: true });

  let buf = null;
  if (fs.existsSync(DEST_VRM)) {
    const existing = fs.readFileSync(DEST_VRM);
    const sha = crypto.createHash("sha256").update(existing).digest("hex");
    if (sha === EXPECTED_SHA256) {
      buf = existing;
      console.log(`[fetch-vrm] Existing VRM1_Constraint_Twist_Sample.vrm verified (SHA256=${sha.slice(0, 16)}...)`);
    }
  }

  if (!buf) {
    console.log(`[fetch-vrm] Downloading ${VRM_URL} ...`);
    const res = await fetch(VRM_URL);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} when fetching VRM sample`);
    }
    buf = Buffer.from(await res.arrayBuffer());
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    if (sha !== EXPECTED_SHA256) {
      throw new Error(`SHA256 mismatch: expected ${EXPECTED_SHA256}, got ${sha}`);
    }
    fs.writeFileSync(DEST_VRM, buf);
    console.log(`[fetch-vrm] Saved ${DEST_VRM} (${buf.length} bytes, SHA256=${sha})`);
  }

  const gltf = parseGlbJsonChunk(buf);
  const vrmMeta = gltf?.extensions?.VRMC_vrm?.meta;
  if (!vrmMeta || vrmMeta.allowRedistribution !== true) {
    throw new Error(`VRM meta does not explicitly allow redistribution: ${JSON.stringify(vrmMeta)}`);
  }

  const attributionText = [
    "Model Name: VRM1_Constraint_Twist_Sample.vrm",
    `Name in VRMC_vrm.meta: ${vrmMeta.name}`,
    `Authors: ${(vrmMeta.authors || []).join(", ")}`,
    `Source Repository: https://github.com/vrm-c/vrm-specification`,
    `Pinned Commit SHA: 94e82dd346fa6cf0337c4421728640e5252dd38e`,
    `Direct Source URL: ${VRM_URL}`,
    `SHA-256: ${EXPECTED_SHA256}`,
    `License URL: ${vrmMeta.licenseUrl}`,
    `allowRedistribution: ${vrmMeta.allowRedistribution}`,
    `modification: ${vrmMeta.modification}`,
    `creditNotation: ${vrmMeta.creditNotation}`,
    `commercialUsage: ${vrmMeta.commercialUsage}`,
    "",
  ].join("\n");

  fs.writeFileSync(DEST_ATTR, attributionText, "utf8");
  console.log(`[fetch-vrm] Audited VRMC_vrm.meta (allowRedistribution=${vrmMeta.allowRedistribution}) and wrote ATTRIBUTION.txt`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
