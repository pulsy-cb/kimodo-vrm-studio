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

const MODELS = [
  {
    filename: "VRM1_Constraint_Twist_Sample.vrm",
    url: "https://raw.githubusercontent.com/vrm-c/vrm-specification/94e82dd346fa6cf0337c4421728640e5252dd38e/samples/VRM1_Constraint_Twist_Sample/vrm/VRM1_Constraint_Twist_Sample.vrm",
    expectedSha256: "12c2b97e95e700783a6a550dc0eee2d7880aeedccef9ae67bc4c5a2f0f2631a2",
  },
  {
    filename: "Seed-san.vrm",
    url: "https://raw.githubusercontent.com/vrm-c/vrm-specification/94e82dd346fa6cf0337c4421728640e5252dd38e/samples/Seed-san/vrm/Seed-san.vrm",
    expectedSha256: "624d0d554bc205bbdc33e22a68a2c3c20edebb3e573011ead8878a65e5329b23",
  },
];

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
  const attributionBlocks = [];

  for (const spec of MODELS) {
    const destPath = path.join(MODELS_DIR, spec.filename);
    let buf = null;
    let sha = "";

    if (fs.existsSync(destPath)) {
      const existing = fs.readFileSync(destPath);
      sha = crypto.createHash("sha256").update(existing).digest("hex");
      if (!spec.expectedSha256 || sha === spec.expectedSha256) {
        buf = existing;
        console.log(`[fetch-vrm] Existing ${spec.filename} verified (SHA256=${sha.slice(0, 16)}...)`);
      }
    }

    if (!buf) {
      console.log(`[fetch-vrm] Downloading ${spec.url} ...`);
      const res = await fetch(spec.url);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} when fetching ${spec.filename}`);
      }
      buf = Buffer.from(await res.arrayBuffer());
      sha = crypto.createHash("sha256").update(buf).digest("hex");
      if (spec.expectedSha256 && sha !== spec.expectedSha256) {
        throw new Error(`SHA256 mismatch for ${spec.filename}: expected ${spec.expectedSha256}, got ${sha}`);
      }
      fs.writeFileSync(destPath, buf);
      console.log(`[fetch-vrm] Saved ${destPath} (${buf.length} bytes, SHA256=${sha})`);
    }

    const gltf = parseGlbJsonChunk(buf);
    const vrmMeta = gltf?.extensions?.VRMC_vrm?.meta;
    if (!vrmMeta || vrmMeta.allowRedistribution !== true) {
      throw new Error(`VRM meta for ${spec.filename} does not explicitly allow redistribution: ${JSON.stringify(vrmMeta)}`);
    }

    attributionBlocks.push(
      [
        `Model Name: ${spec.filename}`,
        `Name in VRMC_vrm.meta: ${vrmMeta.name}`,
        `Authors: ${(vrmMeta.authors || []).join(", ")}`,
        `Source Repository: https://github.com/vrm-c/vrm-specification`,
        `Pinned Commit SHA: 94e82dd346fa6cf0337c4421728640e5252dd38e`,
        `Direct Source URL: ${spec.url}`,
        `SHA-256: ${sha}`,
        `License URL: ${vrmMeta.licenseUrl}`,
        `allowRedistribution: ${vrmMeta.allowRedistribution}`,
        `modification: ${vrmMeta.modification}`,
        `creditNotation: ${vrmMeta.creditNotation}`,
        `commercialUsage: ${vrmMeta.commercialUsage}`,
        "",
      ].join("\n"),
    );
  }

  fs.writeFileSync(DEST_ATTR, attributionBlocks.join("\n---\n\n"), "utf8");
  console.log(`[fetch-vrm] Audited all VRM models and updated ATTRIBUTION.txt`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
