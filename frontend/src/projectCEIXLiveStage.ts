/**
 * Interactive 3D WebGL Stage for any Short Project (`?project=<projectId>`, default `cEIXddIdtFI`)
 * directly inside the Kimodo VRM Studio browser viewport.
 *
 * Driven 100% by declarative JSON files:
 * - `/stagings/<projectId>.json` (sets, story props, VFX animations, actor trajectories, gaze, hand IK & Kimodo interactions)
 * - `/shotlists/<projectId>.json` (fast-paced camera cuts, subject-relative `frame` specs, and real exported city decor `.glb`)
 * - `/casts/<projectId>.json` (resolved Polyfork `.glb` characters per story role)
 */

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { InteractionSession } from "./interactionApi";
import type { ShortCutDefinition } from "./studioShortDirector";
import {
  buildStagingRuntime,
  evaluateStagingFrame,
  type StagingDecorStageSpec,
  type StagingDocument,
  type StagingLoadedActor,
  type StagingRuntime,
} from "./studioShortStaging";

export const CEIX_SHOTLIST_URL = "/shotlists/cEIXddIdtFI.json";

export class ProjectCEIXLiveStage {
  public readonly root = new THREE.Group();
  public autoDirectorCamera = true;
  public projectId = "cEIXddIdtFI";

  private isLoaded = false;
  private isLoading = false;
  private cuts: ShortCutDefinition[] = [];
  private stagingDoc: StagingDocument | null = null;
  private runtime: StagingRuntime | null = null;

  private hudBar: HTMLDivElement | null = null;
  private hudTitleBadge: HTMLSpanElement | null = null;
  private hudCutText: HTMLSpanElement | null = null;
  private hudSceneButtons: HTMLDivElement | null = null;
  private subtitleOverlay: HTMLDivElement | null = null;
  private onSeekFrame: ((frame: number) => void) | null = null;

  constructor(
    parentGroup: THREE.Group,
    private readonly onReady: () => void,
  ) {
    this.root.name = "ProjectLiveStage";
    this.root.visible = false;
    parentGroup.add(this.root);

    const urlProject =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("project") : null;
    if (urlProject) {
      this.projectId = urlProject;
    }
  }

  public setProjectId(projectId: string): void {
    if (this.projectId === projectId && (this.isLoaded || this.isLoading)) return;
    this.projectId = projectId;
    this.isLoaded = false;
    this.isLoading = false;
    this.cuts = [];
    this.stagingDoc = null;
    if (this.runtime) {
      this.root.remove(this.runtime.root);
      this.runtime = null;
    }
    if (this.hudTitleBadge) {
      this.hudTitleBadge.textContent = `PROJET API ${this.projectId} (3D LIVE)`;
    }
  }

  public setSeekCallback(cb: (frame: number) => void): void {
    this.onSeekFrame = cb;
  }

  public getDurationFrames(): number {
    return this.stagingDoc?.durationFrames ?? 849;
  }

  public hide(): void {
    this.root.visible = false;
    if (this.hudBar) this.hudBar.style.display = "none";
    if (this.subtitleOverlay) this.subtitleOverlay.style.display = "none";
  }

  private ensureDomOverlay(): void {
    if (typeof document === "undefined" || this.hudBar) return;
    const viewport = document.getElementById("viewport") ?? document.body;

    const bar = document.createElement("div");
    bar.id = "ceix-live-director-bar";
    bar.style.cssText =
      "position:absolute;top:12px;left:12px;right:12px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:rgba(15,23,42,0.88);backdrop-filter:blur(8px);border:1px solid rgba(56,189,248,0.45);border-radius:10px;color:#f8fafc;font:600 12px/1.3 system-ui,sans-serif;z-index:50;pointer-events:auto;";

    const leftInfo = document.createElement("div");
    leftInfo.style.cssText = "display:flex;align-items:center;gap:10px;";
    const titleBadge = document.createElement("span");
    titleBadge.style.cssText = "background:#0284c7;color:#fff;padding:3px 8px;border-radius:6px;font-weight:800;";
    titleBadge.textContent = `PROJET API ${this.projectId} (3D LIVE)`;
    this.hudTitleBadge = titleBadge;
    const cutSpan = document.createElement("span");
    cutSpan.style.color = "#bae6fd";
    this.hudCutText = cutSpan;
    leftInfo.append(titleBadge, cutSpan);

    const controlsDiv = document.createElement("div");
    controlsDiv.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";

    const camBtn = document.createElement("button");
    camBtn.style.cssText =
      "padding:5px 10px;border-radius:6px;border:1px solid #38bdf8;background:#0369a1;color:#fff;font:700 11px system-ui,sans-serif;cursor:pointer;";
    const updateCamBtnText = () => {
      camBtn.textContent = this.autoDirectorCamera
        ? "🎥 Caméra Réalisateur (Cuts Auto) — Cliquer pour Caméra Libre 3D"
        : "🕹️ Caméra Libre 3D (Souris Orbit) — Cliquer pour Cuts Auto";
      camBtn.style.background = this.autoDirectorCamera ? "#0369a1" : "#15803d";
    };
    updateCamBtnText();
    camBtn.addEventListener("click", () => {
      this.autoDirectorCamera = !this.autoDirectorCamera;
      updateCamBtnText();
      this.onReady();
    });
    controlsDiv.appendChild(camBtn);

    const sceneBtns = document.createElement("div");
    sceneBtns.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
    this.hudSceneButtons = sceneBtns;
    controlsDiv.appendChild(sceneBtns);

    bar.append(leftInfo, controlsDiv);
    viewport.appendChild(bar);
    this.hudBar = bar;

    const sub = document.createElement("div");
    sub.id = "ceix-live-subtitles";
    sub.style.cssText =
      "position:absolute;bottom:22px;left:16px;right:16px;text-align:center;pointer-events:none;z-index:45;";
    viewport.appendChild(sub);
    this.subtitleOverlay = sub;
  }

  private populateSceneButtons(doc: StagingDocument): void {
    if (!this.hudSceneButtons) return;
    this.hudSceneButtons.innerHTML = "";
    const fps = doc.fps ?? 24;
    doc.scenes.forEach((sc, idx) => {
      const btn = document.createElement("button");
      const startSec = (sc.startFrame / fps).toFixed(1);
      btn.textContent = sc.label ? `Scène ${idx + 1} (${startSec}s)` : `${sc.id} (${startSec}s)`;
      btn.style.cssText =
        "padding:4px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.4);background:rgba(30,41,59,0.9);color:#e2e8f0;font:600 11px system-ui,sans-serif;cursor:pointer;";
      btn.addEventListener("click", () => {
        if (this.onSeekFrame) this.onSeekFrame(sc.startFrame + 3);
      });
      this.hudSceneButtons!.appendChild(btn);
    });
  }

  private ensureProjectLoaded(): boolean {
    if (this.isLoaded) return true;
    if (this.isLoading) return false;
    this.isLoading = true;

    const pid = this.projectId;
    const loader = new GLTFLoader();

    const loadPolyActor = async (url: string, scale = 1): Promise<StagingLoadedActor> => {
      const gltf = await loader.loadAsync(url);
      gltf.scene.traverse((o) => {
        if (/attach-(left|right)hand/.test(o.name)) o.visible = false;
      });
      gltf.scene.scale.setScalar(scale);
      this.root.add(gltf.scene);
      return {
        root: gltf.scene,
        session: new InteractionSession(gltf.scene),
      };
    };

    Promise.all([
      fetch(`/shotlists/${pid}.json`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`shotlist HTTP ${r.status}`)))),
      fetch(`/stagings/${pid}.json`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`staging HTTP ${r.status}`)))),
      fetch(`/casts/${pid}.json`)
        .then((r) => (r.ok ? r.json() : { characters: {} }))
        .catch(() => ({ characters: {} })),
    ])
      .then(async ([shotDoc, stagingDoc, castDoc]) => {
        this.cuts = shotDoc.cuts as ShortCutDefinition[];
        this.stagingDoc = stagingDoc as StagingDocument;
        this.populateSceneButtons(this.stagingDoc);

        // Collect all unique actorIds referenced across scenes
        const actorIds = new Set<string>();
        for (const sc of this.stagingDoc.scenes) {
          for (const tr of sc.actors) actorIds.add(tr.actorId);
        }

        const castMap = (castDoc?.characters ?? {}) as Record<string, { glb: string; scale?: number }>;
        const fallbackMap = this.stagingDoc.castFallback ?? {};

        const loadedActors: Record<string, StagingLoadedActor> = {};
        await Promise.all(
          [...actorIds].map(async (actorId) => {
            const entry = castMap[actorId];
            const glbUrl = entry?.glb ?? fallbackMap[actorId] ?? "/models/polyfork/leo.glb";
            const scale = entry?.scale ?? 1;
            loadedActors[actorId] = await loadPolyActor(glbUrl, scale);
          }),
        );

        let decorScene: THREE.Object3D | null = null;
        let decorStages: Record<string, StagingDecorStageSpec> | null = null;
        if (shotDoc.decor?.glb && shotDoc.decor?.stages) {
          try {
            const decorGltf = await loader.loadAsync(shotDoc.decor.glb);
            decorScene = decorGltf.scene;
            decorStages = shotDoc.decor.stages as Record<string, StagingDecorStageSpec>;
          } catch (err) {
            console.warn(`Failed to load real decor ${shotDoc.decor.glb}, falling back to procedural sets:`, err);
          }
        }

        this.runtime = buildStagingRuntime({
          doc: this.stagingDoc,
          parentGroup: this.root,
          actors: loadedActors,
          decorLoadedScene: decorScene,
          decorStages,
        });

        this.isLoaded = true;
        this.isLoading = false;
        this.onReady();
      })
      .catch((err) => {
        console.error(`Failed to load project ${pid} live stage:`, err);
        this.isLoading = false;
      });

    return false;
  }

  public evaluateFrame(
    frameIdx: number,
    camera?: THREE.PerspectiveCamera,
    orbitTarget?: THREE.Vector3,
  ): {
    summary: string;
    cutLabel: string;
    allNatural: boolean;
  } {
    this.root.visible = true;
    this.ensureDomOverlay();
    if (this.hudBar) this.hudBar.style.display = "flex";
    if (this.subtitleOverlay) this.subtitleOverlay.style.display = "block";

    if (!this.ensureProjectLoaded() || !this.runtime || !this.stagingDoc) {
      return {
        summary: `Chargement du projet ${this.projectId} (décors, acteurs Polyfork, staging JSON)...`,
        cutLabel: "",
        allNatural: true,
      };
    }

    const fps = this.stagingDoc.fps ?? 24;
    const totalFrames = this.stagingDoc.durationFrames;
    const f = THREE.MathUtils.clamp(Math.round(frameIdx), 0, Math.max(0, totalFrames - 1));
    const tGlobal = f / fps;
    const totalSec = (totalFrames / fps).toFixed(1);

    const evalRes = evaluateStagingFrame({
      runtime: this.runtime,
      cuts: this.cuts,
      frame: f,
      camera,
      applyCamera: this.autoDirectorCamera,
      orbitTarget,
    });

    if (this.hudCutText) {
      this.hudCutText.textContent = `${evalRes.activeCut.label} (Cut ${evalRes.cutIndex + 1}/${this.cuts.length} · ${tGlobal.toFixed(1)}s / ${totalSec}s)`;
    }

    const segments = this.stagingDoc.narrationSegments ?? [];
    const activeSeg = segments.find((s) => tGlobal >= s.start && tGlobal <= s.end + 0.15);
    if (this.subtitleOverlay) {
      this.subtitleOverlay.innerHTML = activeSeg
        ? `<span style="display:inline-block;padding:7px 14px;background:rgba(9,13,22,0.85);color:#facc15;border:1px solid rgba(250,204,21,0.4);border-radius:10px;font:800 15px/1.35 system-ui,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.5);">${activeSeg.text}</span>`
        : "";
    }

    return {
      summary: `${this.projectId} 3D Live · ${evalRes.activeCut.label} (Cut ${evalRes.cutIndex + 1}/${this.cuts.length})`,
      cutLabel: evalRes.activeCut.label,
      allNatural: evalRes.allNatural,
    };
  }
}
