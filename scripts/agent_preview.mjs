#!/usr/bin/env node
/**
 * Headless Playwright preview renderer for the autonomous agent (`preview_frames` tool).
 * Loads `viewer.html`, injects the motion JSON directly via `__KIMODO_VIEWER__.loadMotionJson`,
 * seeks each requested frame & camera preset, saves PNGs, and prints JSON results on stdout.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    out[argv[i].replace(/^--/, "")] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv);
const baseUrl = (args["base-url"] || "http://127.0.0.1:5192").replace(/\/$/, "");
const motionPath = args["motion-path"];
const frames = (args.frames || "0").split(",").map((s) => parseInt(s, 10)).filter((n) => Number.isFinite(n));
const cameras = (args.cameras || "front").split(",").map((s) => s.trim()).filter(Boolean);
const outDir = args["out-dir"] || "/tmp/agent_preview";
fs.mkdirSync(outDir, { recursive: true });

const motionJson = JSON.parse(fs.readFileSync(motionPath, "utf-8"));
const execPath = fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined;

const browser = await chromium.launch({
  ...(execPath ? { executablePath: execPath } : {}),
  headless: true,
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader"],
});

try {
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  await page.goto(`${baseUrl}/viewer.html`, { waitUntil: "networkidle", timeout: 40000 });
  await page.waitForFunction(() => window.__KIMODO_VIEWER__ && window.__KIMODO_VIEWER__.ready, { timeout: 30000 });
  await page.evaluate((m) => {
    window.__KIMODO_VIEWER__.setPlaying(false);
    window.__KIMODO_VIEWER__.loadMotionJson(m, "preview");
  }, motionJson);

  const results = [];
  for (const f of frames) {
    for (const cam of cameras) {
      const telemetry = await page.evaluate(
        ({ fr, preset }) => {
          if (window.__KIMODO_VIEWER__.setCamera) {
            window.__KIMODO_VIEWER__.setCamera(preset);
          }
          return window.__KIMODO_VIEWER__.seekToFrame(fr);
        },
        { fr: f, preset: cam },
      );
      const pngPath = path.join(outDir, `f${f}_${cam}.png`);
      await page.screenshot({ path: pngPath });
      results.push({ frame: f, camera: cam, png_path: pngPath, telemetry: telemetry || {} });
    }
  }
  process.stdout.write(JSON.stringify(results));
} finally {
  await browser.close();
}
