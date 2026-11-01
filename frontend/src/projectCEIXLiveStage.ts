/**
 * Interactive 3D WebGL Stage for Project `cEIXddIdtFI` ("He Hacked His School One Last Time")
 * directly inside the Kimodo VRM Studio browser viewport.
 *
 * Allows the user to:
 * - Watch all 4 scenes, 6 Polyfork characters, props, and 26 fast-paced camera cuts live in 3D WebGL.
 * - Toggle at any time between **🎥 Caméra Réalisateur (26 Cuts Auto)** and **🕹️ Caméra Libre 3D (OrbitControls avec la souris)**.
 * - Jump directly to Scene 1 (Bureau), Scene 2 (Labo), Scene 3 (Couloir en feu), or Scene 4 (Sécurité) or scrub any frame `0..848`.
 */

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { InteractionSession } from "./interactionApi";
import { createSlopSmartphoneProp } from "./slopStudioAdapter";
import {
  evaluateFluidShortCharacterPose,
  evaluateShortCameraCut,
  sampleFluidTrajectory,
  type ShortCutDefinition,
} from "./studioShortDirector";

export const PROJECT_CEIX_FAST_CUTS: ShortCutDefinition[] = [
  // ================= SCENE 1: BUREAU DU PROVISEUR (0..169f / 0.00..7.04s — 6 CUTS) =================
  {
    id: "S1_CUT_01_WIDE_PUSH",
    sceneId: "SCENE_01",
    label: "Plan 1 · Confrontation Bureau",
    startFrame: 0,
    endFrame: 34,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [1.15, 1.56, 2.15], target: [0.0, 1.12, -0.35], fovDeg: 54 },
    to: { pos: [0.85, 1.46, 1.75], target: [0.0, 1.16, -0.45], fovDeg: 48 },
  },
  {
    id: "S1_CUT_02_INSERT_BADGE",
    sceneId: "SCENE_01",
    label: "Plan 2 · Insert Badge Cloné",
    startFrame: 34,
    endFrame: 66,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [0.52, 1.08, 0.32], target: [0.08, 0.78, -0.18], fovDeg: 28 },
    to: { pos: [0.38, 0.98, 0.18], target: [0.08, 0.77, -0.20], fovDeg: 24 },
  },
  {
    id: "S1_CUT_03_PROVISEUR_AUTHORITY",
    sceneId: "SCENE_01",
    label: "Plan 3 · Contre-plongée Proviseur",
    startFrame: 66,
    endFrame: 105,
    easing: "smooth",
    shakeIntensity: 0.003,
    from: { pos: [-0.45, 1.18, 0.85], target: [0.0, 1.38, -0.95], fovDeg: 32 },
    to: { pos: [-0.32, 1.22, 0.62], target: [0.0, 1.40, -0.95], fovDeg: 29 },
  },
  {
    id: "S1_CUT_04_JASON_CLOSEUP",
    sceneId: "SCENE_01",
    label: "Plan 4 · Gros plan Jason",
    startFrame: 105,
    endFrame: 132,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [0.38, 1.24, -0.35], target: [0.0, 1.16, 1.12], fovDeg: 28 },
    to: { pos: [0.28, 1.22, -0.15], target: [0.0, 1.16, 1.12], fovDeg: 25 },
  },
  {
    id: "S1_CUT_05_ULTIMATUM_LEAN",
    sceneId: "SCENE_01",
    label: "Plan 5 · Ultimatum (« Un seul hack de plus »)",
    startFrame: 132,
    endFrame: 153,
    easing: "punch_in",
    shakeIntensity: 0.005,
    from: { pos: [0.28, 1.26, 0.42], target: [0.0, 1.32, -0.88], fovDeg: 30 },
    to: { pos: [0.16, 1.24, 0.22], target: [0.0, 1.30, -0.88], fovDeg: 26 },
  },
  {
    id: "S1_CUT_06_JASON_NOD",
    sceneId: "SCENE_01",
    label: "Plan 6 · Réaction grave de Jason",
    startFrame: 153,
    endFrame: 169,
    easing: "smooth",
    shakeIntensity: 0.003,
    from: { pos: [-0.26, 1.22, 0.10], target: [0.0, 1.15, 1.12], fovDeg: 25 },
    to: { pos: [-0.20, 1.20, 0.25], target: [0.0, 1.15, 1.12], fovDeg: 24 },
  },

  // ================= SCENE 2: LABO DE ROBOTIQUE (169..246f / 7.04..10.25s — 4 CUTS) =================
  {
    id: "S2_CUT_07_LAB_ESTABLISH",
    sceneId: "SCENE_02",
    label: "Plan 7 · Labo de Robotique (Maya)",
    startFrame: 169,
    endFrame: 189,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [1.05, 1.38, -0.45], target: [0.0, 1.05, 0.72], fovDeg: 40 },
    to: { pos: [0.78, 1.30, -0.22], target: [0.0, 1.02, 0.72], fovDeg: 35 },
  },
  {
    id: "S2_CUT_08_INSERT_BATTERY",
    sceneId: "SCENE_02",
    label: "Plan 8 · Insert Batterie en surchauffe",
    startFrame: 189,
    endFrame: 205,
    easing: "punch_in",
    shakeIntensity: 0.009,
    from: { pos: [0.35, 1.02, 0.12], target: [0.0, 0.80, 0.56], fovDeg: 26 },
    to: { pos: [0.22, 0.94, 0.24], target: [0.0, 0.80, 0.56], fovDeg: 20 },
  },
  {
    id: "S2_CUT_09_SPARK_EXPLOSION",
    sceneId: "SCENE_02",
    label: "Plan 9 · EXPLOSION & Recul de Maya",
    startFrame: 205,
    endFrame: 228,
    easing: "whip_out",
    shakeIntensity: 0.022,
    from: { pos: [-0.45, 1.18, 0.05], target: [0.0, 1.12, 0.88], fovDeg: 34, rollRad: -0.05 },
    to: { pos: [-0.72, 1.26, -0.25], target: [0.0, 1.15, 1.12], fovDeg: 42, rollRad: 0.03 },
  },
  {
    id: "S2_CUT_10_TURN_TO_EXIT",
    sceneId: "SCENE_02",
    label: "Plan 10 · Fuite vers la porte verrouillée",
    startFrame: 228,
    endFrame: 246,
    easing: "punch_in",
    shakeIntensity: 0.012,
    from: { pos: [0.55, 1.28, 0.25], target: [-0.15, 1.15, 1.22], fovDeg: 36 },
    to: { pos: [0.38, 1.25, 0.45], target: [-0.28, 1.15, 1.30], fovDeg: 32 },
  },

  // ================= SCENE 3: COULOIR EN FEU & SAUVETAGE (246..627f / 10.25..26.125s — 10 CUTS) =================
  {
    id: "S3_CUT_11_CORRIDOR_SPRINT",
    sceneId: "SCENE_03",
    label: "Plan 11 · Alarme incendie & Course de Jason",
    startFrame: 246,
    endFrame: 288,
    easing: "punch_in",
    shakeIntensity: 0.014,
    from: { pos: [0.42, 1.25, -1.35], target: [-0.10, 1.15, 2.20], fovDeg: 44, rollRad: -0.025 },
    to: { pos: [0.32, 1.18, -0.55], target: [-0.35, 1.15, 1.05], fovDeg: 36, rollRad: 0.015 },
  },
  {
    id: "S3_CUT_12_INSERT_LOCKED_HANDLE",
    sceneId: "SCENE_03",
    label: "Plan 12 · Insert Poignée verrouillée (« sauf une »)",
    startFrame: 288,
    endFrame: 325,
    easing: "punch_in",
    shakeIntensity: 0.016,
    from: { pos: [-0.22, 1.15, 0.35], target: [-0.88, 1.08, 0.92], fovDeg: 28 },
    to: { pos: [-0.35, 1.10, 0.50], target: [-0.92, 1.06, 0.94], fovDeg: 23 },
  },
  {
    id: "S3_CUT_13_MAYA_BEHIND_GLASS",
    sceneId: "SCENE_03",
    label: "Plan 13 · Maya piégée derrière la vitre enfumée",
    startFrame: 325,
    endFrame: 368,
    easing: "punch_in",
    shakeIntensity: 0.011,
    from: { pos: [-0.15, 1.32, 1.05], target: [-1.35, 1.22, 1.08], fovDeg: 32 },
    to: { pos: [-0.32, 1.30, 1.05], target: [-1.35, 1.24, 1.08], fovDeg: 26 },
  },
  {
    id: "S3_CUT_14_TEACHER_ARRIVES_KEYS",
    sceneId: "SCENE_03",
    label: "Plan 14 · Professeur accourant avec passe-partout",
    startFrame: 368,
    endFrame: 412,
    easing: "punch_in",
    shakeIntensity: 0.012,
    from: { pos: [-0.38, 1.28, 1.65], target: [0.32, 1.20, -1.10], fovDeg: 38 },
    to: { pos: [-0.25, 1.26, 1.15], target: [0.28, 1.22, -0.25], fovDeg: 31 },
  },
  {
    id: "S3_CUT_15_READER_RED_FAIL",
    sceneId: "SCENE_03",
    label: "Plan 15 · Insert Lecteur mural (Échec · LED ROUGE)",
    startFrame: 412,
    endFrame: 456,
    easing: "punch_in",
    shakeIntensity: 0.013,
    from: { pos: [-0.25, 1.26, 0.22], target: [-1.02, 1.18, 0.72], fovDeg: 27 },
    to: { pos: [-0.38, 1.22, 0.34], target: [-1.05, 1.18, 0.72], fovDeg: 22 },
  },
  {
    id: "S3_CUT_16_RIP_WALL_BOX",
    sceneId: "SCENE_03",
    label: "Plan 16 · Insert Arrachage du boîtier mural",
    startFrame: 456,
    endFrame: 502,
    easing: "punch_in",
    shakeIntensity: 0.018,
    from: { pos: [-0.12, 1.34, 0.25], target: [-1.05, 1.22, 0.72], fovDeg: 30 },
    to: { pos: [-0.24, 1.28, 0.38], target: [-1.08, 1.20, 0.72], fovDeg: 25 },
  },
  {
    id: "S3_CUT_17_PLUG_SMARTPHONE",
    sceneId: "SCENE_03",
    label: "Plan 17 · Insert Branchement du smartphone",
    startFrame: 502,
    endFrame: 538,
    easing: "punch_in",
    shakeIntensity: 0.008,
    from: { pos: [-0.28, 1.24, 1.28], target: [-1.02, 1.16, 0.74], fovDeg: 26 },
    to: { pos: [-0.36, 1.22, 1.15], target: [-1.04, 1.16, 0.74], fovDeg: 22 },
  },
  {
    id: "S3_CUT_18_LOCK_GREEN",
    sceneId: "SCENE_03",
    label: "Plan 18 · Forçage du verrou (Voyant VERT)",
    startFrame: 538,
    endFrame: 564,
    easing: "punch_in",
    shakeIntensity: 0.007,
    from: { pos: [0.48, 1.38, -0.35], target: [-0.95, 1.24, 0.85], fovDeg: 40 },
    to: { pos: [0.35, 1.34, -0.15], target: [-0.95, 1.24, 0.85], fovDeg: 35 },
  },
  {
    id: "S3_CUT_19_DOOR_OPENS_RESCUE",
    sceneId: "SCENE_03",
    label: "Plan 19 · Ouverture de la porte & libération de Maya",
    startFrame: 564,
    endFrame: 596,
    easing: "whip_out",
    shakeIntensity: 0.008,
    from: { pos: [0.55, 1.38, 1.85], target: [-0.88, 1.18, 0.95], fovDeg: 38 },
    to: { pos: [0.68, 1.40, 1.65], target: [-0.55, 1.18, 0.45], fovDeg: 40 },
  },
  {
    id: "S3_CUT_20_CCTV_HIGH_ANGLE",
    sceneId: "SCENE_03",
    label: "Plan 20 · Plongée Caméra de Surveillance (CCTV REC)",
    startFrame: 596,
    endFrame: 627,
    easing: "smooth",
    shakeIntensity: 0.002,
    from: { pos: [0.85, 2.55, -1.25], target: [-0.65, 1.15, 0.75], fovDeg: 46 },
    to: { pos: [0.75, 2.48, -1.05], target: [-0.65, 1.18, 0.78], fovDeg: 42 },
  },

  // ================= SCENE 4: BUREAU & AGENTS DE SÉCURITÉ (627..849f / 26.125..35.375s — 6 CUTS) =================
  {
    id: "S4_CUT_21_SECURITY_REVIEW",
    sceneId: "SCENE_04",
    label: "Plan 21 · Visionnage vidéo par la sécurité",
    startFrame: 627,
    endFrame: 672,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [0.95, 1.56, 1.85], target: [-0.45, 1.18, -0.45], fovDeg: 52 },
    to: { pos: [0.72, 1.48, 1.45], target: [-0.45, 1.18, -0.48], fovDeg: 46 },
  },
  {
    id: "S4_CUT_22_PROVISEUR_COLD_STARE",
    sceneId: "SCENE_04",
    label: "Plan 22 · Regard glacial du Proviseur",
    startFrame: 672,
    endFrame: 710,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [-0.52, 1.38, 0.25], target: [-0.12, 1.38, -0.82], fovDeg: 32 },
    to: { pos: [-0.38, 1.40, 0.02], target: [-0.16, 1.40, -0.80], fovDeg: 27 },
  },
  {
    id: "S4_CUT_23_ORDER_DELETE",
    sceneId: "SCENE_04",
    label: "Plan 23 · « Supprimez ça. » (Geste d'autorité)",
    startFrame: 710,
    endFrame: 748,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [-0.65, 1.40, 0.85], target: [-0.22, 1.26, -0.78], fovDeg: 38 },
    to: { pos: [-0.52, 1.36, 0.58], target: [-0.22, 1.28, -0.78], fovDeg: 34 },
  },
  {
    id: "S4_CUT_24_GUARDS_REACTION",
    sceneId: "SCENE_04",
    label: "Plan 24 · Échange de regards des agents Miller & Davis",
    startFrame: 748,
    endFrame: 782,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [0.42, 1.38, -0.15], target: [-0.75, 1.28, -0.45], fovDeg: 32 },
    to: { pos: [0.25, 1.36, -0.18], target: [-0.75, 1.28, -0.45], fovDeg: 28 },
  },
  {
    id: "S4_CUT_25_INSERT_DELETE_KEY",
    sceneId: "SCENE_04",
    label: "Plan 25 · Insert Suppression de la vidéo sur console",
    startFrame: 782,
    endFrame: 816,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [-0.15, 1.12, 0.18], target: [-0.52, 0.85, -0.32], fovDeg: 28 },
    to: { pos: [-0.22, 1.04, 0.05], target: [-0.52, 0.82, -0.32], fovDeg: 24 },
  },
  {
    id: "S4_CUT_26_FINAL_AUTHORITY",
    sceneId: "SCENE_04",
    label: "Plan 26 · « Jason a agi sous mes ordres. »",
    startFrame: 816,
    endFrame: 849,
    easing: "smooth",
    shakeIntensity: 0.002,
    from: { pos: [0.48, 1.36, 0.35], target: [-0.35, 1.25, -0.65], fovDeg: 32 },
    to: { pos: [0.35, 1.34, 0.22], target: [-0.28, 1.28, -0.72], fovDeg: 28 },
  },
];

const NARRATION_SEGMENTS = [
  { start: 0.0, end: 4.3, text: "Ce lycéen clone les badges sécurisés de ses profs jusqu'au dernier avertissement." },
  { start: 4.4, end: 6.9, text: "« Un seul hack de plus et tu es viré. »" },
  { start: 7.04, end: 10.2, text: "Des mois plus tard, une batterie explose au labo de robotique." },
  { start: 10.25, end: 14.2, text: "Toutes les portes coupe-feu s'ouvrent… sauf une : sa petite sœur Maya est prise au piège." },
  { start: 14.3, end: 18.8, text: "Un prof accourt avec le passe-partout, mais le lecteur mural est grillé." },
  { start: 18.9, end: 23.8, text: "Sans hésiter, Jason arrache le boîtier mural, branche son téléphone et force le verrou." },
  { start: 23.9, end: 26.1, text: "Au-dessus, une caméra filme toute la scène." },
  { start: 26.15, end: 30.8, text: "Le lendemain, devant les agents de sécurité qui visionnent la vidéo, le proviseur les fixe froidement :" },
  { start: 30.9, end: 35.35, text: "« Supprimez ça. Jason a agi sous mes ordres. »" },
];

interface LoadedCastActor {
  root: THREE.Group;
  session: InteractionSession;
}

export class ProjectCEIXLiveStage {
  public readonly root = new THREE.Group();
  public autoDirectorCamera = true;
  private isLoaded = false;
  private isLoading = false;

  private jason!: LoadedCastActor;
  private proviseur!: LoadedCastActor;
  private maya!: LoadedCastActor;
  private professeur!: LoadedCastActor;
  private agentMiller!: LoadedCastActor;
  private agentDavis!: LoadedCastActor;

  private readonly setAdmin = new THREE.Group();
  private readonly setLab = new THREE.Group();
  private readonly setCorridor = new THREE.Group();

  private adminScreenGlow!: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  private propBadge!: THREE.Mesh;
  private propBattery!: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  private sparkGroup = new THREE.Group();
  private doorGroup = new THREE.Group();
  private readerLed!: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  private wallBoxCover!: THREE.Mesh;
  private alarmLight!: THREE.PointLight;
  private jasonPhone = createSlopSmartphoneProp();
  private teacherKeys!: THREE.Mesh;

  private hudBar: HTMLDivElement | null = null;
  private hudCutText: HTMLSpanElement | null = null;
  private hudCamBtn: HTMLButtonElement | null = null;
  private subtitleOverlay: HTMLDivElement | null = null;
  private onSeekFrame: ((frame: number) => void) | null = null;

  constructor(
    parentGroup: THREE.Group,
    private readonly onReady: () => void,
  ) {
    this.root.name = "ProjectCEIXLiveStage";
    this.root.visible = false;
    parentGroup.add(this.root);
    this.buildSetsAndProps();
  }

  public setSeekCallback(cb: (frame: number) => void): void {
    this.onSeekFrame = cb;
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
    titleBadge.textContent = "PROJET API cEIXddIdtFI (3D LIVE)";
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
        ? "🎥 Caméra Réalisateur (26 Cuts Auto) — Cliquer pour Caméra Libre 3D"
        : "🕹️ Caméra Libre 3D (Souris Orbit) — Cliquer pour 26 Cuts Auto";
      camBtn.style.background = this.autoDirectorCamera ? "#0369a1" : "#15803d";
    };
    updateCamBtnText();
    camBtn.addEventListener("click", () => {
      this.autoDirectorCamera = !this.autoDirectorCamera;
      updateCamBtnText();
      this.onReady();
    });
    this.hudCamBtn = camBtn;
    controlsDiv.appendChild(camBtn);

    const scenes: Array<{ label: string; frame: number }> = [
      { label: "Scène 1 · Bureau (0s)", frame: 5 },
      { label: "Scène 2 · Explosion Labo (7s)", frame: 172 },
      { label: "Scène 3 · Couloir & Hack (10.2s)", frame: 250 },
      { label: "Scène 4 · Sécurité (26.1s)", frame: 632 },
    ];
    for (const sc of scenes) {
      const btn = document.createElement("button");
      btn.textContent = sc.label;
      btn.style.cssText =
        "padding:4px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.4);background:rgba(30,41,59,0.9);color:#e2e8f0;font:600 11px system-ui,sans-serif;cursor:pointer;";
      btn.addEventListener("click", () => {
        if (this.onSeekFrame) this.onSeekFrame(sc.frame);
      });
      controlsDiv.appendChild(btn);
    }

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

  private buildSetsAndProps(): void {
    const addBox = (
      parent: THREE.Object3D,
      size: [number, number, number],
      pos: [number, number, number],
      color: number,
      emissive = 0,
      opacity = 1.0,
    ) => {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(...size),
        new THREE.MeshStandardMaterial({
          color,
          roughness: 0.72,
          emissive,
          emissiveIntensity: emissive ? 0.85 : 0,
          transparent: opacity < 1.0,
          opacity,
        }),
      );
      m.position.fromArray(pos);
      parent.add(m);
      return m;
    };

    // Set 1 & 4: Bureau du Proviseur
    addBox(this.setAdmin, [7.0, 0.06, 7.0], [0, -0.03, 0], 0x5c4033);
    addBox(this.setAdmin, [7.0, 3.4, 0.14], [0, 1.7, -2.2], 0x1e293b);
    addBox(this.setAdmin, [0.14, 3.4, 7.0], [-2.6, 1.7, 0], 0x334155);
    addBox(this.setAdmin, [1.8, 2.2, 0.35], [1.3, 1.1, -1.95], 0x451a03);
    addBox(this.setAdmin, [1.65, 0.05, 0.78], [0, 0.74, -0.32], 0x451a03);
    addBox(this.setAdmin, [1.55, 0.72, 0.06], [0, 0.36, 0.02], 0x290f02);
    addBox(this.setAdmin, [0.08, 0.72, 0.72], [-0.76, 0.36, -0.32], 0x290f02);
    addBox(this.setAdmin, [0.08, 0.72, 0.72], [0.76, 0.36, -0.32], 0x290f02);
    addBox(this.setAdmin, [0.54, 0.06, 0.54], [0, 0.43, 1.15], 0x1e293b);
    addBox(this.setAdmin, [0.54, 0.55, 0.06], [0, 0.72, 1.40], 0x1e293b);

    addBox(this.setAdmin, [0.58, 0.36, 0.03], [-0.48, 1.04, -0.34], 0x0f172a);
    this.adminScreenGlow = addBox(this.setAdmin, [0.54, 0.32, 0.01], [-0.48, 1.04, -0.32], 0x38bdf8, 0x0284c7);
    addBox(this.setAdmin, [0.08, 0.14, 0.08], [-0.48, 0.82, -0.34], 0x1e293b);
    addBox(this.setAdmin, [0.36, 0.015, 0.14], [-0.48, 0.77, -0.18], 0x334155);
    this.propBadge = addBox(this.setAdmin, [0.086, 0.008, 0.054], [0.08, 0.77, -0.20], 0x38bdf8, 0x0284c7);
    this.root.add(this.setAdmin);

    // Set 2: Labo de Robotique
    addBox(this.setLab, [7.0, 0.06, 7.0], [0, -0.03, 0], 0x334155);
    addBox(this.setLab, [7.0, 3.4, 0.14], [0, 1.7, 2.2], 0x0f172a);
    addBox(this.setLab, [0.14, 3.4, 7.0], [-2.5, 1.7, 0], 0x1e293b);
    addBox(this.setLab, [1.5, 0.05, 0.72], [0, 0.74, 0.56], 0xe2e8f0);
    addBox(this.setLab, [1.4, 0.72, 0.65], [0, 0.36, 0.56], 0x475569);
    addBox(this.setLab, [0.28, 0.12, 0.24], [-0.18, 0.82, 0.56], 0x64748b);
    this.propBattery = addBox(this.setLab, [0.14, 0.08, 0.10], [0.05, 0.80, 0.56], 0xf59e0b, 0xd97706);

    for (let i = 0; i < 18; i++) {
      const s = new THREE.Mesh(
        new THREE.SphereGeometry(0.018, 8, 8),
        new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? 0xfef08a : 0xf97316 }),
      );
      this.sparkGroup.add(s);
    }
    this.sparkGroup.position.set(0.05, 0.84, 0.56);
    this.sparkGroup.visible = false;
    this.setLab.add(this.sparkGroup);
    this.root.add(this.setLab);

    // Set 3: Couloir du Lycée
    addBox(this.setCorridor, [5.0, 0.06, 9.0], [0, -0.03, 0.5], 0x475569);
    addBox(this.setCorridor, [0.16, 3.4, 9.0], [1.45, 1.7, 0.5], 0x1e293b);
    addBox(this.setCorridor, [0.16, 3.4, 3.2], [-1.10, 1.7, -1.6], 0x334155);
    addBox(this.setCorridor, [0.16, 3.4, 3.2], [-1.10, 1.7, 3.2], 0x334155);
    addBox(this.setCorridor, [0.16, 1.1, 1.6], [-1.10, 2.85, 0.8], 0x334155);
    addBox(this.setCorridor, [0.45, 2.0, 1.8], [1.18, 1.0, 0.2], 0x1d4ed8);

    this.doorGroup.position.set(-1.08, 0, 1.50);
    addBox(this.doorGroup, [0.08, 2.25, 0.92], [0, 1.125, -0.46], 0x7f1d1d);
    addBox(this.doorGroup, [0.02, 0.65, 0.42], [0, 1.48, -0.46], 0x93c5fd, 0x1e3a8a, 0.42);
    addBox(this.doorGroup, [0.08, 0.03, 0.14], [0.06, 1.04, -0.14], 0xe2e8f0);
    this.setCorridor.add(this.doorGroup);

    addBox(this.setCorridor, [0.05, 0.16, 0.11], [-1.02, 1.18, 0.72], 0x0f172a);
    this.readerLed = addBox(this.setCorridor, [0.02, 0.035, 0.035], [-0.99, 1.22, 0.72], 0xef4444, 0xdc2626);
    this.wallBoxCover = addBox(this.setCorridor, [0.04, 0.14, 0.10], [-0.98, 1.16, 0.72], 0x64748b);
    addBox(this.setCorridor, [0.14, 0.10, 0.22], [0.82, 2.58, -1.20], 0xe2e8f0);

    this.alarmLight = new THREE.PointLight(0xef4444, 0, 7.5);
    this.alarmLight.position.set(0, 2.75, 0.85);
    this.setCorridor.add(this.alarmLight);

    this.root.add(this.setCorridor);
    this.root.add(this.jasonPhone);

    this.teacherKeys = new THREE.Mesh(
      new THREE.BoxGeometry(0.07, 0.09, 0.015),
      new THREE.MeshStandardMaterial({ color: 0xfacc15, emissive: 0xca8a04, emissiveIntensity: 0.5 }),
    );
    this.root.add(this.teacherKeys);
  }

  private ensureActorsLoaded(): boolean {
    if (this.isLoaded) return true;
    if (this.isLoading) return false;
    this.isLoading = true;

    const loader = new GLTFLoader();
    const loadPoly = async (url: string, scale = 1): Promise<LoadedCastActor> => {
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

    // Cast resolved by `scripts/polyfork_assets.mjs cast cEIXddIdtFI` (one real Polyfork character per story character).
    // Falls back to the 4 historical models if the cast file has not been generated yet.
    const FALLBACK: Record<string, string> = {
      CHAR_JASON: "/models/polyfork/leo.glb",
      CHAR_PROVISEUR: "/models/polyfork/owner.glb",
      CHAR_SOEUR: "/models/polyfork/emma.glb",
      CHAR_PROFESSEUR: "/models/polyfork/owner.glb",
      CHAR_AGENT_SECURITE_1: "/models/polyfork/sarah.glb",
      CHAR_AGENT_SECURITE_2: "/models/polyfork/leo.glb",
    };
    const castPromise: Promise<Record<string, { glb: string; scale: number }>> = fetch("/casts/cEIXddIdtFI.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`cast HTTP ${r.status}`))))
      .then((c) => c.characters as Record<string, { glb: string; scale: number }>)
      .catch((e) => {
        console.warn("cEIXddIdtFI cast not available, using fallback models:", e);
        return {};
      });

    castPromise
      .then((cast) => {
        const load = (charId: string) => {
          const entry = cast[charId];
          return loadPoly(entry?.glb ?? FALLBACK[charId], entry?.scale ?? 1);
        };
        return Promise.all([
          load("CHAR_JASON"),
          load("CHAR_PROVISEUR"),
          load("CHAR_SOEUR"),
          load("CHAR_PROFESSEUR"),
          load("CHAR_AGENT_SECURITE_1"),
          load("CHAR_AGENT_SECURITE_2"),
        ]);
      })
      .then(([jason, proviseur, maya, professeur, agentMiller, agentDavis]) => {
        this.jason = jason;
        this.proviseur = proviseur;
        this.maya = maya;
        this.professeur = professeur;
        this.agentMiller = agentMiller;
        this.agentDavis = agentDavis;
        this.isLoaded = true;
        this.isLoading = false;
        this.onReady();
      })
      .catch((err) => {
        console.error("Failed to load cEIXddIdtFI Polyfork cast:", err);
        this.isLoading = false;
      });

    return false;
  }

  public evaluateFrame(
    frame849: number,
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

    const f = THREE.MathUtils.clamp(Math.round(frame849), 0, 848);
    const tGlobal = f / 24;
    const camEval = evaluateShortCameraCut(PROJECT_CEIX_FAST_CUTS, f, 24);

    if (camera && this.autoDirectorCamera) {
      camera.position.fromArray(camEval.position);
      camera.up.set(Math.sin(camEval.rollRad), Math.cos(camEval.rollRad), 0);
      camera.lookAt(...camEval.target);
      camera.fov = camEval.fovDeg;
      camera.updateProjectionMatrix();
      if (orbitTarget) {
        orbitTarget.fromArray(camEval.target);
      }
    } else if (camera) {
      camera.up.set(0, 1, 0);
    }

    if (this.hudCutText) {
      this.hudCutText.textContent = `${camEval.activeCut.label} (Cut ${camEval.cutIndex + 1}/26 · ${tGlobal.toFixed(1)}s / 35.4s)`;
    }

    const activeSeg = NARRATION_SEGMENTS.find((s) => tGlobal >= s.start && tGlobal <= s.end + 0.15);
    if (this.subtitleOverlay) {
      this.subtitleOverlay.innerHTML = activeSeg
        ? `<span style="display:inline-block;padding:7px 14px;background:rgba(9,13,22,0.85);color:#facc15;border:1px solid rgba(250,204,21,0.4);border-radius:10px;font:800 15px/1.35 system-ui,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.5);">${activeSeg.text}</span>`
        : "";
    }

    if (!this.isLoaded) {
      this.ensureActorsLoaded();
      return {
        summary: "Chargement des 6 acteurs Polyfork (cEIXddIdtFI)...",
        cutLabel: camEval.activeCut.label,
        allNatural: true,
      };
    }

    this.setAdmin.visible = false;
    this.setLab.visible = false;
    this.setCorridor.visible = false;
    this.jason.root.visible = false;
    this.proviseur.root.visible = false;
    this.maya.root.visible = false;
    this.professeur.root.visible = false;
    this.agentMiller.root.visible = false;
    this.agentDavis.root.visible = false;
    this.jasonPhone.visible = false;
    this.teacherKeys.visible = false;
    this.sparkGroup.visible = false;
    this.alarmLight.intensity = 0;

    let allNatural = true;

    if (f < 169) {
      const tLocal = f / 24;
      this.setAdmin.visible = true;
      this.jason.root.visible = true;
      this.proviseur.root.visible = true;
      this.propBadge.visible = true;

      const provTraj = sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0, y: 0, z: -1.05 }, yawDegrees: 0 },
          { timeSeconds: 4.4, positionMeters: { x: 0, y: 0, z: -0.96 }, yawDegrees: 0 },
          { timeSeconds: 5.4, positionMeters: { x: 0, y: 0, z: -0.86 }, yawDegrees: 0 },
          { timeSeconds: 7.05, positionMeters: { x: 0, y: 0, z: -0.86 }, yawDegrees: 0 },
        ],
        tLocal,
      );
      const isUltimatum = tLocal >= 4.4;
      const badgeTap = Math.sin(tLocal * 7.5) * 0.025;
      const provRightTarget = isUltimatum
        ? new THREE.Vector3(-0.24, 0.79, -0.38)
        : new THREE.Vector3(0.08, 0.8 + Math.max(0, badgeTap), -0.22);
      const provLeftTarget = isUltimatum ? new THREE.Vector3(0.24, 0.79, -0.38) : undefined;

      const rProv = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.proviseur.session,
        position: provTraj.position,
        headingRad: provTraj.headingRad,
        speedMps: provTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld:
          tLocal > 1.2 && tLocal < 2.8
            ? new THREE.Vector3(0.08, 0.77, -0.2)
            : new THREE.Vector3(0, 1.18, 1.15),
        torsoEulerOffsetRad: isUltimatum ? [0.22, 0, 0] : [0.06, 0, 0],
        rightHandTargetWorld: provRightTarget,
        rightHandWeight: 0.95,
        leftHandTargetWorld: provLeftTarget,
        leftHandWeight: isUltimatum ? 0.92 : 0.0,
        speechEnergy: tLocal >= 4.4 ? 0.9 : 0.45,
      });

      const nodPitch = tLocal >= 5.2 ? Math.sin((tLocal - 5.2) * 5.5) * 0.09 : 0;
      const rJason = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.jason.session,
        position: new THREE.Vector3(0, 0, 1.15),
        headingRad: Math.PI,
        posture: "seated",
        seatSurfaceYM: 0.45,
        timeSeconds: tGlobal,
        lookAtWorld:
          tLocal > 1.3 && tLocal < 2.7
            ? new THREE.Vector3(0.08, 0.77, -0.2)
            : new THREE.Vector3(0, 1.42 + nodPitch, -0.92),
        leftHandTargetWorld: new THREE.Vector3(-0.18, 0.68, 0.95),
        leftHandWeight: 0.85,
        rightHandTargetWorld: new THREE.Vector3(0.18, 0.68, 0.95),
        rightHandWeight: 0.85,
      });
      allNatural = rProv.naturalness.isNatural && rJason.naturalness.isNatural;
    } else if (f < 246) {
      const tLocal = (f - 169) / 24;
      this.setLab.visible = true;
      this.maya.root.visible = true;

      const isExploding = tLocal >= 1.35;
      this.propBattery.material.color.setHex(isExploding ? 0xef4444 : 0xf59e0b);
      this.propBattery.material.emissive.setHex(isExploding ? 0xdc2626 : 0xd97706);

      if (isExploding) {
        this.sparkGroup.visible = true;
        const burstT = tLocal - 1.35;
        this.sparkGroup.children.forEach((sp, idx) => {
          const angle = idx * 1.37 + burstT * 8.0;
          const radius = 0.05 + ((burstT * 0.55 + idx * 0.04) % 0.42);
          sp.position.set(
            Math.cos(angle) * radius,
            Math.abs(Math.sin(angle * 1.7)) * radius * 1.3,
            Math.sin(angle) * radius,
          );
        });
      }

      const mayaTraj = sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0, y: 0, z: 0.96 }, yawDegrees: 180 },
          { timeSeconds: 1.35, positionMeters: { x: 0, y: 0, z: 0.96 }, yawDegrees: 180 },
          { timeSeconds: 2.15, positionMeters: { x: -0.08, y: 0, z: 1.28 }, yawDegrees: 170 },
          { timeSeconds: 3.2, positionMeters: { x: -0.38, y: 0, z: 1.42 }, yawDegrees: 115 },
        ],
        tLocal,
      );

      let leftTarget: THREE.Vector3 | undefined;
      let rightTarget: THREE.Vector3 | undefined;
      let torsoOffset: [number, number, number] = [0.1, 0, 0];

      if (tLocal < 1.35) {
        const tinker = Math.sin(tLocal * 9.0) * 0.02;
        leftTarget = new THREE.Vector3(-0.14, 0.84 + tinker, 0.62);
        rightTarget = new THREE.Vector3(0.05, 0.83 - tinker, 0.58);
      } else if (tLocal < 2.35) {
        torsoOffset = [-0.14, 0, 0];
        leftTarget = mayaTraj.position.clone().add(new THREE.Vector3(-0.16, 1.36, -0.18));
        rightTarget = mayaTraj.position.clone().add(new THREE.Vector3(0.16, 1.38, -0.18));
      }

      const rMaya = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.maya.session,
        position: mayaTraj.position,
        headingRad: mayaTraj.headingRad,
        speedMps: mayaTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: new THREE.Vector3(0.05, 0.82, 0.56),
        torsoEulerOffsetRad: torsoOffset,
        leftHandTargetWorld: leftTarget,
        leftHandWeight: leftTarget ? 0.95 : 0.0,
        rightHandTargetWorld: rightTarget,
        rightHandWeight: rightTarget ? 0.95 : 0.0,
      });
      allNatural = rMaya.naturalness.isNatural;
    } else if (f < 627) {
      const tLocal = (f - 246) / 24;
      this.setCorridor.visible = true;
      this.jason.root.visible = true;
      this.maya.root.visible = true;

      this.alarmLight.intensity = 1.6 + Math.sin(tGlobal * 14.0) * 1.2;

      const isUnlocked = tLocal >= 12.2;
      this.readerLed.material.color.setHex(isUnlocked ? 0x22c55e : 0xef4444);
      this.readerLed.material.emissive.setHex(isUnlocked ? 0x16a34a : 0xdc2626);

      if (tLocal < 9.1) {
        this.wallBoxCover.position.set(-0.98, 1.16, 0.72);
        this.wallBoxCover.rotation.set(0, 0, 0);
        this.wallBoxCover.visible = true;
      } else {
        const dropT = Math.min(1, (tLocal - 9.1) / 0.5);
        this.wallBoxCover.position.set(-0.82, 1.16 - dropT * 1.12, 0.65);
        this.wallBoxCover.rotation.set(dropT * 1.4, 0.4, dropT * 1.1);
      }

      const openRatio = THREE.MathUtils.smoothstep(tLocal, 12.9, 14.3);
      this.doorGroup.rotation.y = -openRatio * 1.18;

      const jasonTraj = sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0.05, y: 0, z: 2.35 }, yawDegrees: 180 },
          { timeSeconds: 1.75, positionMeters: { x: -0.48, y: 0, z: 0.95 }, yawDegrees: -90 },
          { timeSeconds: 5.5, positionMeters: { x: -0.45, y: 0, z: 1.12 }, yawDegrees: -85 },
          { timeSeconds: 8.6, positionMeters: { x: -0.46, y: 0, z: 0.74 }, yawDegrees: -90 },
          { timeSeconds: 13.0, positionMeters: { x: -0.46, y: 0, z: 0.74 }, yawDegrees: -90 },
          { timeSeconds: 15.8, positionMeters: { x: -0.35, y: 0, z: 0.82 }, yawDegrees: -75 },
        ],
        tLocal,
      );

      let jasonLeft: THREE.Vector3 | undefined;
      let jasonRight: THREE.Vector3 | undefined;
      let jasonLook = new THREE.Vector3(-1.02, 1.18, 0.92);

      if (tLocal >= 1.75 && tLocal < 3.4) {
        const shake = Math.sin(tLocal * 22.0) * 0.025;
        jasonRight = new THREE.Vector3(-0.92, 1.05 + shake, 0.95);
        jasonLook = new THREE.Vector3(-1.05, 1.24, 1.05);
      } else if (tLocal >= 3.4 && tLocal < 5.2) {
        jasonLeft = new THREE.Vector3(-0.92, 1.28, 1.02);
        jasonLook = new THREE.Vector3(-1.35, 1.24, 1.05);
      } else if (tLocal >= 8.7 && tLocal < 10.5) {
        const pull = Math.sin((tLocal - 8.7) * 14.0) * 0.03;
        jasonLeft = new THREE.Vector3(-0.92 + pull, 1.18, 0.78);
        jasonRight = new THREE.Vector3(-0.92 + pull, 1.16, 0.66);
        jasonLook = new THREE.Vector3(-1.02, 1.18, 0.72);
      } else if (tLocal >= 10.5 && tLocal < 12.9) {
        this.jasonPhone.visible = true;
        this.jasonPhone.position.set(-0.94, 1.14, 0.72);
        this.jasonPhone.rotation.set(-0.35, Math.PI / 2, 0);
        jasonLeft = new THREE.Vector3(-0.96, 1.18, 0.74);
        jasonRight = new THREE.Vector3(-0.92, 1.13, 0.72);
        jasonLook = new THREE.Vector3(-0.96, 1.15, 0.72);
      } else if (tLocal >= 12.9 && tLocal < 14.4) {
        jasonRight = new THREE.Vector3(-0.88, 1.06, 0.95);
        jasonLook = new THREE.Vector3(-1.1, 1.2, 1.02);
      } else if (tLocal >= 14.4) {
        jasonLook = new THREE.Vector3(0.82, 2.58, -1.2);
      }

      const rJason = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.jason.session,
        position: jasonTraj.position,
        headingRad: jasonTraj.headingRad,
        speedMps: jasonTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: jasonLook,
        leftHandTargetWorld: jasonLeft,
        leftHandWeight: jasonLeft ? 0.95 : 0.0,
        rightHandTargetWorld: jasonRight,
        rightHandWeight: jasonRight ? 0.95 : 0.0,
      });

      const mayaTraj = sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: -1.42, y: 0, z: 1.05 }, yawDegrees: 90 },
          { timeSeconds: 13.0, positionMeters: { x: -1.35, y: 0, z: 1.05 }, yawDegrees: 90 },
          { timeSeconds: 14.8, positionMeters: { x: -0.68, y: 0, z: 1.08 }, yawDegrees: 80 },
          { timeSeconds: 15.85, positionMeters: { x: -0.62, y: 0, z: 1.08 }, yawDegrees: 75 },
        ],
        tLocal,
      );
      const mayaGlassHands = tLocal < 12.8;
      const rMaya = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.maya.session,
        position: mayaTraj.position,
        headingRad: mayaTraj.headingRad,
        speedMps: mayaTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: jasonTraj.position.clone().add(new THREE.Vector3(0, 1.35, 0)),
        leftHandTargetWorld: mayaGlassHands ? new THREE.Vector3(-1.12, 1.28, 1.15) : undefined,
        leftHandWeight: mayaGlassHands ? 0.9 : 0.0,
        rightHandTargetWorld: mayaGlassHands ? new THREE.Vector3(-1.12, 1.26, 0.95) : undefined,
        rightHandWeight: mayaGlassHands ? 0.9 : 0.0,
      });

      let profNat = true;
      if (tLocal >= 4.2) {
        this.professeur.root.visible = true;
        this.teacherKeys.visible = true;
        const profTraj = sampleFluidTrajectory(
          [
            { timeSeconds: 4.2, positionMeters: { x: 0.35, y: 0, z: -1.65 }, yawDegrees: 0 },
            { timeSeconds: 6.4, positionMeters: { x: -0.42, y: 0, z: 0.42 }, yawDegrees: -75 },
            { timeSeconds: 8.6, positionMeters: { x: -0.42, y: 0, z: 0.42 }, yawDegrees: -75 },
            { timeSeconds: 9.6, positionMeters: { x: 0.25, y: 0, z: 0.15 }, yawDegrees: -45 },
            { timeSeconds: 15.85, positionMeters: { x: 0.25, y: 0, z: 0.15 }, yawDegrees: -45 },
          ],
          tLocal,
        );

        let profRight: THREE.Vector3 | undefined;
        if (tLocal >= 6.4 && tLocal < 8.6) {
          const trySwipe = Math.sin((tLocal - 6.4) * 10.0) * 0.03;
          profRight = new THREE.Vector3(-0.92, 1.18 + trySwipe, 0.72);
        } else {
          profRight = profTraj.position.clone().add(new THREE.Vector3(-0.18, 1.05, 0.22));
        }
        this.teacherKeys.position.copy(profRight);

        const rProf = evaluateFluidShortCharacterPose({
          sessionOrAvatar: this.professeur.session,
          position: profTraj.position,
          headingRad: profTraj.headingRad,
          speedMps: profTraj.speedMps,
          posture: "standing",
          timeSeconds: tGlobal,
          lookAtWorld: new THREE.Vector3(-1.02, 1.18, 0.72),
          rightHandTargetWorld: profRight,
          rightHandWeight: 0.92,
        });
        profNat = rProf.naturalness.isNatural;
      }

      allNatural = rJason.naturalness.isNatural && rMaya.naturalness.isNatural && profNat;
    } else {
      const tLocal = (f - 627) / 24;
      this.setAdmin.visible = true;
      this.proviseur.root.visible = true;
      this.agentMiller.root.visible = true;
      this.agentDavis.root.visible = true;
      this.propBadge.visible = false;

      const isDeleted = tLocal >= 7.2;
      this.adminScreenGlow.material.color.setHex(isDeleted ? 0x22c55e : 0x38bdf8);
      this.adminScreenGlow.material.emissive.setHex(isDeleted ? 0x16a34a : 0x0284c7);

      const provTraj = sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0.0, y: 0, z: -0.88 }, yawDegrees: -15 },
          { timeSeconds: 2.8, positionMeters: { x: -0.08, y: 0, z: -0.84 }, yawDegrees: -32 },
          { timeSeconds: 5.3, positionMeters: { x: -0.22, y: 0, z: -0.78 }, yawDegrees: -48 },
          { timeSeconds: 9.25, positionMeters: { x: -0.22, y: 0, z: -0.78 }, yawDegrees: -48 },
        ],
        tLocal,
      );

      let provRightHand: THREE.Vector3 | undefined;
      if (tLocal >= 5.2 && tLocal < 7.1) {
        provRightHand = new THREE.Vector3(-0.42, 1.12, -0.42);
      } else if (tLocal >= 7.1) {
        provRightHand = new THREE.Vector3(-0.26, 0.78, -0.42);
      }

      const rProv = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.proviseur.session,
        position: provTraj.position,
        headingRad: provTraj.headingRad,
        speedMps: provTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld:
          tLocal < 2.2
            ? new THREE.Vector3(-0.48, 1.04, -0.34)
            : new THREE.Vector3(-0.68, 1.38, -0.35),
        rightHandTargetWorld: provRightHand,
        rightHandWeight: provRightHand ? 0.95 : 0.0,
        speechEnergy: tLocal >= 5.2 ? 0.95 : 0.0,
      });

      const millerTraj = sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: -0.68, y: 0, z: 0.22 }, yawDegrees: 165 },
          { timeSeconds: 5.4, positionMeters: { x: -0.68, y: 0, z: 0.22 }, yawDegrees: 155 },
          { timeSeconds: 7.2, positionMeters: { x: -0.58, y: 0, z: 0.14 }, yawDegrees: 160 },
          { timeSeconds: 9.25, positionMeters: { x: -0.58, y: 0, z: 0.14 }, yawDegrees: 160 },
        ],
        tLocal,
      );
      const millerLook =
        tLocal < 3.2
          ? new THREE.Vector3(-0.48, 1.04, -0.34)
          : tLocal >= 5.4 && tLocal < 6.4
            ? new THREE.Vector3(-0.92, 1.38, 0.05)
            : tLocal >= 6.5 && tLocal < 8.0
              ? new THREE.Vector3(-0.52, 0.78, -0.18)
              : provTraj.position.clone().add(new THREE.Vector3(0, 1.42, 0));

      const rMiller = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.agentMiller.session,
        position: millerTraj.position,
        headingRad: millerTraj.headingRad,
        speedMps: millerTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: millerLook,
        torsoEulerOffsetRad: tLocal < 3.0 || (tLocal >= 6.5 && tLocal < 8.0) ? [0.14, 0, 0] : [0, 0, 0],
        rightHandTargetWorld:
          tLocal >= 6.4 ? new THREE.Vector3(-0.5, 0.8, -0.18) : new THREE.Vector3(-0.48, 0.92, -0.1),
        rightHandWeight: 0.92,
      });

      const davisPos = new THREE.Vector3(-0.98, 0, 0.05);
      const davisLook =
        tLocal < 3.2
          ? new THREE.Vector3(-0.48, 1.04, -0.34)
          : tLocal >= 5.4 && tLocal < 6.4
            ? millerTraj.position.clone().add(new THREE.Vector3(0, 1.38, 0))
            : provTraj.position.clone().add(new THREE.Vector3(0, 1.42, 0));
      const rDavis = evaluateFluidShortCharacterPose({
        sessionOrAvatar: this.agentDavis.session,
        position: davisPos,
        headingRad: THREE.MathUtils.degToRad(135),
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: davisLook,
        torsoEulerOffsetRad: tLocal >= 6.8 ? [0.09, 0, 0] : [0, 0, 0],
      });

      allNatural =
        rProv.naturalness.isNatural &&
        rMiller.naturalness.isNatural &&
        rDavis.naturalness.isNatural;
    }

    return {
      summary: `cEIXddIdtFI 3D Live · ${camEval.activeCut.label} (Cut ${camEval.cutIndex + 1}/26)`,
      cutLabel: camEval.activeCut.label,
      allNatural,
    };
  }
}
