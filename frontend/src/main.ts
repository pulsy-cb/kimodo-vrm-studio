/**
 * Main Entry Point for Kimodo VRM Studio (Three.js r180 + @pixiv/three-vrm + Rapier3D).
 */

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { createAvatarCollisionRig } from "./collisionSystem";
import { computeAnatomicalPalmBasis, HandDebugVisualizer } from "./handGripSystem";
import {
  exportObjectProfileToJson,
  getInteractableObjectProfile,
  getPluggableGraspGenerator,
  importObjectProfileFromJson,
  type InteractableObjectProfile,
} from "./interactableObjectProfile";
import { InteractionController, type V2InteractionModeId } from "./interactionController";
import {
  AvatarSlot,
  KimodoVRMRetargeter,
  loadVrmAvatar,
  parseBvhToVrmMotionData,
} from "./retargeter";
import { createStudioRoomAndPhysics, StudioProps } from "./sceneProps";
import {
  PhalangeAndAnchorDebugVisualizer,
  solveDeskButtonPressInteraction,
  solveDiscreteKeyboardTypingInteraction,
  solveInterAvatarSheetTransfer,
  solveSingleHandObjectInteraction,
  solveTwoHandGamepadInteraction,
} from "./specializedSolvers";
import { buildAvatarInteractionProfile } from "./avatarInteractionProfile";
import * as interactionApi from "./interactionApi";
import { isStudioShowcaseMode, StudioLiveShowcaseController } from "./studioLiveShowcase";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { BUILTIN_OBJECT_PROFILES } from "./interactableObjectProfile";
import type {
  FrameTelemetry,
  ScenarioManifestEntry,
  ScenariosManifest,
  VrmMotionData,
} from "./types";

declare global {
  interface Window {
    __KIMODO_STUDIO__?: {
      ready: boolean;
      currentScenarioId: string;
      currentMode: "vrm_json" | "bvh";
      currentAvatarUrl: string;
      loadScenario: (scenarioId: string, mode?: "vrm_json" | "bvh") => Promise<void>;
      switchAvatarModel: (vrmUrl: string) => Promise<FrameTelemetry | null>;
      setV2InteractionMode: (mode: V2InteractionModeId) => FrameTelemetry | null;
      seekToFrame: (frameIdx: number, skipRender?: boolean) => FrameTelemetry | null;
      setPlaying: (playing: boolean) => void;
      resetToTPose: () => void;
      getTelemetry: () => FrameTelemetry | null;
      getPayloadPreview: () => Record<string, unknown>;
      setGizmoPosition: (targetKey: string, x: number, y: number, z: number) => void;
      setCameraPreset: (preset: "overview" | "desk" | "chair" | "bed" | "conversation") => void;
      setCameraLookAt: (px: number, py: number, pz: number, tx: number, ty: number, tz: number, fov?: number) => void;
      focusCameraOnHand: (side?: "left" | "right" | "auto") => void;
      setCollisionEnabled: (enabled: boolean) => FrameTelemetry | null;
      setDebugColliders: (visible: boolean) => FrameTelemetry | null;
      setDebugHands: (visible: boolean) => FrameTelemetry | null;
      exportObjectProfileJson: (objectId?: string) => string;
      importObjectProfileJson: (jsonText: string) => InteractableObjectProfile;
      computeGraspViaApi: (objectId?: string, actionId?: string, side?: "left" | "right") => Promise<Record<string, unknown>>;
      _debug?: Record<string, unknown>;
    };
  }
}

const DEFAULT_VRM_URL = "/models/VRM1_Constraint_Twist_Sample.vrm";

async function bootstrapStudio(): Promise<void> {
  const canvas = document.getElementById("three-canvas") as HTMLCanvasElement;
  const canvasWrap = document.getElementById("canvas-wrap") as HTMLElement;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0f16);
  scene.fog = new THREE.FogExp2(0x0b0f16, 0.045);

  const camera = new THREE.PerspectiveCamera(44, 16 / 9, 0.05, 50);
  camera.position.set(-1.35, 1.65, 2.35);

  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.08;
  orbit.target.set(0.2, 0.85, -0.35);
  orbit.update();

  // Studio Lighting
  const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.95);
  hemiLight.position.set(0, 5, 0);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.85);
  keyLight.position.set(-2.5, 4.5, 2.8);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 14;
  const d = 3.6;
  keyLight.shadow.camera.left = -d;
  keyLight.shadow.camera.right = d;
  keyLight.shadow.camera.top = d;
  keyLight.shadow.camera.bottom = -d;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x79c0ff, 0.65);
  rimLight.position.set(3.2, 2.6, -2.5);
  scene.add(rimLight);

  // Resize handling
  const updateViewportSize = () => {
    const w = Math.max(320, canvasWrap.clientWidth);
    const h = Math.max(240, canvasWrap.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };
  window.addEventListener("resize", updateViewportSize);
  updateViewportSize();

  // Build 3D Room, Metric Grid, Props & Rapier3D World
  const props: StudioProps = await createStudioRoomAndPhysics(scene);

  // TransformControls for interactive 3D targets
  const transformControls = new TransformControls(camera, renderer.domElement);
  transformControls.setSize(0.65);
  transformControls.addEventListener("dragging-changed", (event) => {
    orbit.enabled = !event.value;
  });
  const tcHelper = transformControls.getHelper();
  scene.add(tcHelper);

  // Load Avatar A and Avatar B (both using redistributable VRM 1.0 sample, Avatar B subtly tinted warm coral)
  const loadedA = await loadVrmAvatar(DEFAULT_VRM_URL);
  const loadedB = await loadVrmAvatar(DEFAULT_VRM_URL, 0xff9b71);
  scene.add(loadedA.vrm.scene);
  scene.add(loadedB.vrm.scene);
  loadedB.vrm.scene.visible = false;

  const createAvatarSlot = (
    id: "avatar_a" | "avatar_b",
    loaded: { vrm: typeof loadedA.vrm; restHipsY: number; restFootY: number },
    lineColor: number,
  ): AvatarSlot => {
    const debugSkeletonGroup = new THREE.Group();
    debugSkeletonGroup.name = `DebugSkeleton_${id}`;
    scene.add(debugSkeletonGroup);

    const trajectoryLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color: lineColor }),
    );
    trajectoryLine.name = `Trajectory_${id}`;
    scene.add(trajectoryLine);

    return {
      id,
      vrm: loaded.vrm,
      restHipsY: loaded.restHipsY,
      restFootY: loaded.restFootY,
      motion: null,
      debugSkeletonGroup,
      trajectoryLine,
      collisionRig: createAvatarCollisionRig(id, loaded.vrm, props.physicsWorld, scene),
    };
  };

  const slotA = createAvatarSlot("avatar_a", loadedA, 0x58a6ff);
  const slotB = createAvatarSlot("avatar_b", loadedB, 0xf78166);

  const retargeter = new KimodoVRMRetargeter();
  const interactionController = new InteractionController();
  const handDebugVisualizer = new HandDebugVisualizer(scene);
  const phalangeDebugVisualizer = new PhalangeAndAnchorDebugVisualizer(scene);
  let studioShowcase: StudioLiveShowcaseController | null = null;
  let currentAvatarUrl = DEFAULT_VRM_URL;

  // UI Elements
  const scenarioSelect = document.getElementById("scenario-select") as HTMLSelectElement;
  const scenarioDesc = document.getElementById("scenario-description") as HTMLElement;
  const btnReloadScenario = document.getElementById("btn-reload-scenario") as HTMLButtonElement;
  const btnLoadBvhMode = document.getElementById("btn-load-bvh-mode") as HTMLButtonElement;
  const downloadLinksBar = document.getElementById("download-links-bar") as HTMLElement;
  const avatarCountBadge = document.getElementById("avatar-count-badge") as HTMLElement;
  const avatarModelSelect = document.getElementById("avatar-model-select") as HTMLSelectElement | null;
  const v2ModeSelect = document.getElementById("v2-mode-select") as HTMLSelectElement | null;
  const btnCameraHandCloseup = document.getElementById("btn-camera-hand-closeup") as HTMLButtonElement | null;
  const btnExportProfileJson = document.getElementById("btn-export-profile-json") as HTMLButtonElement | null;
  const btnImportProfileJson = document.getElementById("btn-import-profile-json") as HTMLButtonElement | null;
  const profileJsonInput = document.getElementById("profile-json-input") as HTMLInputElement | null;
  const btnComputeGraspApi = document.getElementById("btn-compute-grasp-api") as HTMLButtonElement | null;
  const fsmStateBadge = document.getElementById("fsm-state-badge") as HTMLElement | null;
  const vrmFileInput = document.getElementById("vrm-file-input") as HTMLInputElement;
  const btnResetPose = document.getElementById("btn-reset-pose") as HTMLButtonElement;

  const chkDebugSkeleton = document.getElementById("chk-debug-skeleton") as HTMLInputElement;
  const chkTrajectory = document.getElementById("chk-trajectory") as HTMLInputElement;
  const chkIkEnabled = document.getElementById("chk-ik-enabled") as HTMLInputElement;
  const chkCollisionEnabled = document.getElementById("chk-collision-enabled") as HTMLInputElement;
  const chkDebugColliders = document.getElementById("chk-debug-colliders") as HTMLInputElement;
  const chkDebugHands = document.getElementById("chk-debug-hands") as HTMLInputElement | null;
  const chkGizmos = document.getElementById("chk-gizmos") as HTMLInputElement;
  const collisionDiagBox = document.getElementById("collision-diagnostic-box") as HTMLElement | null;

  const gizmoTargetSelect = document.getElementById("gizmo-target-select") as HTMLSelectElement;
  const gizmoCoordsReadout = document.getElementById("gizmo-coords-readout") as HTMLElement;
  const genModelSelect = document.getElementById("gen-model-select") as HTMLSelectElement;
  const plannerInstructionInput = document.getElementById("planner-instruction-input") as HTMLInputElement | null;
  const btnPlanLlm = document.getElementById("btn-plan-llm") as HTMLButtonElement | null;
  const btnPlanAndRun = document.getElementById("btn-plan-and-run") as HTMLButtonElement | null;
  const genPromptInput = document.getElementById("gen-prompt-input") as HTMLTextAreaElement;
  const genStepsInput = document.getElementById("gen-steps-input") as HTMLInputElement;
  const genCfgInput = document.getElementById("gen-cfg-input") as HTMLInputElement;
  const genSeedInput = document.getElementById("gen-seed-input") as HTMLInputElement;
  const apiTokenInput = document.getElementById("api-token-input") as HTMLInputElement;
  const btnGenerateCloud = document.getElementById("btn-generate-cloud") as HTMLButtonElement;
  const jobLogBox = document.getElementById("job-log-box") as HTMLElement;

  const btnPlayPause = document.getElementById("btn-play-pause") as HTMLButtonElement;
  const btnStepPrev = document.getElementById("btn-step-prev") as HTMLButtonElement;
  const btnStepNext = document.getElementById("btn-step-next") as HTMLButtonElement;
  const speedSelect = document.getElementById("speed-select") as HTMLSelectElement;
  const timelineSlider = document.getElementById("timeline-slider") as HTMLInputElement;
  const frameReadout = document.getElementById("frame-readout") as HTMLElement;
  const hudMetrics = document.getElementById("hud-metrics") as HTMLElement;
  const healthPill = document.getElementById("backend-health-pill") as HTMLElement;
  const smplxPill = document.getElementById("smplx-capability-pill") as HTMLElement;
  const swaggerLink = document.getElementById("swagger-link") as HTMLAnchorElement;

  // Playback State
  let manifest: ScenariosManifest | null = null;
  let currentScenarioId = "test1_walk_stretch";
  let currentMode: "vrm_json" | "bvh" = "vrm_json";
  let isPlaying = true;
  let playbackSpeed = 1.0;
  let currentFrameFloat = 0.0;
  let currentFrameInt = 0;
  let totalFrames = 180;
  let lastTelemetry: FrameTelemetry | null = null;
  let apiBaseUrl = "/api";

  const updateGizmoBinding = () => {
    const key = gizmoTargetSelect.value;
    const mesh = props.gizmoTargets[key];
    if (mesh && chkGizmos.checked) {
      transformControls.attach(mesh);
      tcHelper.visible = true;
      const p = mesh.position;
      gizmoCoordsReadout.textContent = `Cible [${key}]: [${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)}] m`;
    } else {
      transformControls.detach();
      tcHelper.visible = false;
    }
    props.gizmoGroup.visible = chkGizmos.checked;
  };

  transformControls.addEventListener("change", () => {
    const key = gizmoTargetSelect.value;
    const mesh = props.gizmoTargets[key];
    if (mesh) {
      const p = mesh.position;
      gizmoCoordsReadout.textContent = `Cible [${key}]: [${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)}] m`;
      if (!isPlaying) {
        evaluateFrame(currentFrameInt);
      }
    }
  });

  gizmoTargetSelect.addEventListener("change", updateGizmoBinding);
  chkGizmos.addEventListener("change", updateGizmoBinding);
  updateGizmoBinding();

  const renderHud = (tel: FrameTelemetry) => {
    const col = tel.collision;
    const v2 = tel.interactionV2;
    const rows = [
      `Scénario   : ${tel.scenarioId} (${currentMode})${interactionController.v2Mode !== "auto_scenario" ? ` · V2=${interactionController.v2Mode}` : ""}`,
      `Frame / T  : ${String(tel.frameIndex).padStart(3, "0")} / ${tel.totalFrames} (${tel.timeSec.toFixed(2)}s)`,
      `Avatars    : ${tel.avatarCount} actif(s) · ${tel.avatarMorphologyA?.modelLabel ?? "VRM"}`,
      `Hips A (m) : [${tel.hipsWorldPosA.map((v) => v.toFixed(2)).join(", ")}]`,
    ];
    if (tel.hipsWorldPosB) {
      rows.push(`Hips B (m) : [${tel.hipsWorldPosB.map((v) => v.toFixed(2)).join(", ")}] (d=${tel.interAvatarDistM?.toFixed(2)}m)`);
    }
    rows.push(
      `Main D -> 📱: ${tel.rightHandToPhoneDistM.toFixed(3)}m (${tel.smartphoneAttachedToHand ? "SAISI" : "Bureau"})`,
      `Mains ->  💻 : G=${tel.leftHandToKeyboardDistM.toFixed(3)}m | D=${tel.rightHandToKeyboardDistM.toFixed(3)}m`,
      `Pieds Y (m): G=${tel.leftFootWorldPosA[1].toFixed(3)}m | D=${tel.rightFootWorldPosA[1].toFixed(3)}m`,
    );
    if (v2) {
      const fSt = v2.fsmStatus;
      const pm = v2.primaryHandMetrics;
      rows.push(
        `FSM V2     : [${fSt.state}] · Auth=${fSt.owner} · Phal=${pm ? pm.activePhalangeContactCount : 0}/15 · PenMax=${pm ? (pm.maxPhalangePenetrationM * 1000).toFixed(2) : "0.00"}mm`,
      );
    }
    if (col) {
      rows.push(
        `Collisions : ${col.collisionEnabled ? "ON" : "OFF (Brut)"} · PenMax=${(col.resolvedMaxPenetrationM * 1000).toFixed(1)}mm (Avant ${(col.rawMaxPenetrationM * 1000).toFixed(1)}mm)`,
      );
    }
    rows.push(`Contacts IK: ${tel.activeInteractions.length ? tel.activeInteractions.join(", ") : "locomotion au sol"}`);
    hudMetrics.innerHTML = rows.map((r) => `<div>${r}</div>`).join("");

    if (fsmStateBadge) {
      if (v2) {
        const fSt = v2.fsmStatus;
        fsmStateBadge.textContent = `FSM: ${fSt.state} · Auth: ${fSt.owner}${fSt.failureCode ? ` (${fSt.failureCode})` : ""}`;
      } else {
        fsmStateBadge.textContent = `FSM: ${tel.smartphoneAttachedToHand ? "hold_or_use" : "locomotion"}`;
      }
    }

    if (collisionDiagBox && col) {
      const pairStr = col.contacts.length
        ? col.contacts
            .slice(0, 2)
            .map((p) => `${p.bodySegment}↔${p.obstacleId} (${(p.penetrationDepthM * 1000).toFixed(1)}mm)`)
            .join(", ")
        : "0 pénétration active";
      collisionDiagBox.textContent =
        `Rapier3D [${col.collisionEnabled ? "ON" : "OFF (Brut)"}] | Avant: ${(col.rawMaxPenetrationM * 1000).toFixed(1)}mm -> Après: ${(col.resolvedMaxPenetrationM * 1000).toFixed(1)}mm | MeshVRM: ${(col.resolvedMeshMaxPenetrationM * 1000).toFixed(1)}mm | ${pairStr}`;
    }
  };

  const evaluateFrame = (frameIdx: number, skipRender = false): FrameTelemetry | null => {
    if (!slotA.motion) return null;
    const v2Mode = interactionController.v2Mode;
    const isCeixShort = v2Mode === "studio_project_cEIXddIdtFI_short";
    const maxF = isCeixShort ? 849 : Math.max(1, slotA.motion.metadata.n_frames);
    const f = Math.max(0, Math.min(maxF - 1, Math.floor(frameIdx)));
    currentFrameInt = f;
    timelineSlider.value = String(f);
    const fpsEval = isCeixShort ? 24 : slotA.motion.metadata.fps || 30;
    const sec = (f / fpsEval).toFixed(2);
    frameReadout.textContent = `Frame ${String(f).padStart(3, "0")} / ${maxF} · ${sec}s`;

    if (isStudioShowcaseMode(v2Mode)) {
      if (!studioShowcase) {
        studioShowcase = new StudioLiveShowcaseController(scene, () => {
          evaluateFrame(currentFrameInt);
        });
      }
      studioShowcase.activeCamera = camera;
      studioShowcase.activeOrbitTarget = orbit.target;
      studioShowcase.ceixStage.setSeekCallback((targetFrame) => {
        currentFrameFloat = targetFrame;
        evaluateFrame(targetFrame);
      });
      props.deskGroup.visible = false;
      props.laptopGroup.visible = false;
      props.chairGroup.visible = false;
      props.bedGroup.visible = false;
      props.smartphoneMesh.visible = false;
      props.mugMesh.visible = false;
      props.gamepadMesh.visible = false;
      props.sheetMesh.visible = false;
      props.deskButtonGroup.visible = false;
      props.customPropMesh.visible = false;
      slotB.vrm.scene.visible = false;
      slotB.debugSkeletonGroup.visible = false;
      slotB.trajectoryLine.visible = false;
      slotA.trajectoryLine.visible = false;
      lastTelemetry = studioShowcase.evaluateShowcaseFrame(v2Mode, slotA.vrm, f, maxF);
      if (!skipRender) {
        renderHud(lastTelemetry);
        renderer.render(scene, camera);
      }
      return lastTelemetry;
    } else if (studioShowcase && studioShowcase.group.visible) {
      studioShowcase.hideAll();
      props.deskGroup.visible = true;
      props.laptopGroup.visible = true;
      props.chairGroup.visible = true;
      props.bedGroup.visible = true;
      slotA.vrm.scene.visible = true;
      slotA.vrm.scene.position.set(0, 0, 0);
      slotA.vrm.scene.rotation.set(0, 0, 0);
    }

    retargeter.applyFrame(slotA, f, chkDebugSkeleton.checked);
    slotA.trajectoryLine.visible = chkTrajectory.checked;
    const isHandoverMode = v2Mode === "v2_sheet_transfer" || v2Mode === "edge_handover_timeout";
    // Single-avatar V2 modes never show the background avatar of test 6; only the auto
    // scenarios (own motion for B) and the A -> B handover modes display a second character.
    const isSingleAvatarV2Mode = v2Mode !== "auto_scenario" && !isHandoverMode;
    const needsAvatarB = isHandoverMode || (!isSingleAvatarV2Mode && Boolean(slotB.motion));
    if (needsAvatarB && !slotB.vrm.scene.visible) {
      slotB.vrm.scene.visible = true;
      if (!slotB.motion) {
        slotB.motion = slotA.motion;
      }
    } else if (!needsAvatarB && slotB.vrm.scene.visible) {
      slotB.vrm.scene.visible = false;
    }
    const hasB = Boolean(slotB.motion && slotB.vrm.scene.visible);
    if (hasB && slotB.motion) {
      const fB = Math.min(slotB.motion.metadata.n_frames - 1, f);
      retargeter.applyFrame(slotB, fB, chkDebugSkeleton.checked);
      slotB.trajectoryLine.visible = chkTrajectory.checked;
    } else {
      slotB.debugSkeletonGroup.visible = false;
      slotB.trajectoryLine.visible = false;
      slotB.collisionRig.debugGroup.visible = false;
    }

    lastTelemetry = interactionController.applyFrameInteractions(
      currentScenarioId,
      slotA,
      hasB ? slotB : null,
      f,
      props,
      chkIkEnabled.checked,
      chkCollisionEnabled ? chkCollisionEnabled.checked : true,
      chkDebugColliders ? chkDebugColliders.checked : false,
    );
    const showHandDebug = chkDebugHands ? chkDebugHands.checked : false;
    handDebugVisualizer.group.visible = showHandDebug;
    phalangeDebugVisualizer.group.visible = showHandDebug;
    if (showHandDebug) {
      handDebugVisualizer.update(
        slotA.vrm,
        computeAnatomicalPalmBasis(slotA.vrm, "left"),
        computeAnatomicalPalmBasis(slotA.vrm, "right"),
      );
      let activePropGroup: THREE.Object3D | null = props.smartphoneMesh;
      const activeObjId = lastTelemetry.interactionV2?.fsmStatus.objectId ?? "smartphone";
      if (activeObjId === "mug") activePropGroup = props.mugMesh;
      else if (activeObjId === "gamepad") activePropGroup = props.gamepadMesh;
      else if (activeObjId === "sheet") activePropGroup = props.sheetMesh;
      else if (activeObjId === "desk_button") activePropGroup = props.deskButtonGroup;
      else if (activeObjId !== "smartphone" && activeObjId !== "smartphone_xl") activePropGroup = props.customPropMesh;
      phalangeDebugVisualizer.update(
        slotA.vrm,
        interactionController.getOrBuildAvatarProfile(slotA.vrm, "avatar_a", currentAvatarUrl),
        lastTelemetry.interactionV2 ?? null,
        activePropGroup,
      );
    }
    if (!skipRender) {
      renderHud(lastTelemetry);
      renderer.render(scene, camera);
    }
    return lastTelemetry;
  };

  const setCameraPreset = (preset: "overview" | "desk" | "chair" | "bed" | "conversation") => {
    if (preset === "desk") {
      camera.position.set(1.28, 1.56, 0.38);
      orbit.target.set(0.18, 0.90, -0.82);
    } else if (preset === "chair") {
      camera.position.set(-1.15, 1.25, 0.35);
      orbit.target.set(0.0, 0.65, -0.55);
    } else if (preset === "bed") {
      camera.position.set(0.55, 1.45, 1.15);
      orbit.target.set(1.85, 0.62, 0.0);
    } else if (preset === "conversation") {
      camera.position.set(0.0, 1.45, 2.35);
      orbit.target.set(0.0, 0.95, 0.50);
    } else {
      camera.position.set(-1.35, 1.65, 2.35);
      orbit.target.set(0.2, 0.85, -0.35);
    }
    orbit.update();
    renderer.render(scene, camera);
  };

  const loadScenario = async (scenarioId: string, mode: "vrm_json" | "bvh" = "vrm_json"): Promise<void> => {
    if (!manifest) return;
    const entry: ScenarioManifestEntry | undefined = manifest.scenarios.find((s) => s.scenario_id === scenarioId);
    if (!entry) {
      throw new Error(`Scenario ${scenarioId} not found in manifest`);
    }

    currentScenarioId = scenarioId;
    currentMode = mode;
    scenarioSelect.value = scenarioId;
    scenarioDesc.textContent = entry.description;
    avatarCountBadge.textContent = `${entry.avatar_count} avatar${entry.avatar_count > 1 ? "s" : ""}`;

    // Populate download links for all tracks
    downloadLinksBar.innerHTML = entry.tracks
      .map(
        (t) =>
          `<a href="${t.files.bvh}" download>${t.track_id}.bvh</a>` +
          `<a href="${t.files.npz}" download>${t.track_id}.npz</a>` +
          `<a href="${t.files.vrm_json}" download>${t.track_id}.json</a>`,
      )
      .join("");

    // Load Track A
    const trackA = entry.tracks[0];
    const jsonResA = await fetch(trackA.files.vrm_json);
    if (!jsonResA.ok) throw new Error(`Failed to fetch ${trackA.files.vrm_json}`);
    const jsonDataA = (await jsonResA.json()) as VrmMotionData;

    if (mode === "bvh") {
      const bvhResA = await fetch(trackA.files.bvh);
      if (!bvhResA.ok) throw new Error(`Failed to fetch ${trackA.files.bvh}`);
      const bvhTextA = await bvhResA.text();
      slotA.motion = parseBvhToVrmMotionData(bvhTextA, jsonDataA.interaction_events);
    } else {
      slotA.motion = jsonDataA;
    }
    retargeter.rebuildTrajectoryLine(slotA);

    // Load Track B if multi-avatar scenario
    if (entry.avatar_count > 1 && entry.tracks.length > 1) {
      const trackB = entry.tracks[1];
      const jsonResB = await fetch(trackB.files.vrm_json);
      if (!jsonResB.ok) throw new Error(`Failed to fetch ${trackB.files.vrm_json}`);
      const jsonDataB = (await jsonResB.json()) as VrmMotionData;

      if (mode === "bvh") {
        const bvhResB = await fetch(trackB.files.bvh);
        const bvhTextB = await bvhResB.text();
        slotB.motion = parseBvhToVrmMotionData(bvhTextB, jsonDataB.interaction_events);
      } else {
        slotB.motion = jsonDataB;
      }
      slotB.vrm.scene.visible = true;
      retargeter.rebuildTrajectoryLine(slotB);
    } else {
      slotB.motion = null;
      slotB.vrm.scene.visible = false;
      slotB.debugSkeletonGroup.visible = false;
      slotB.trajectoryLine.visible = false;
    }

    totalFrames = slotA.motion.metadata.n_frames;
    timelineSlider.max = String(Math.max(0, totalFrames - 1));
    currentFrameFloat = 0;
    currentFrameInt = 0;

    // Pre-fill prompt box from provenance segments if available
    const prov = jsonDataA.metadata.provenance as { segments?: { prompt: string; duration_sec: number }[] } | undefined;
    if (prov?.segments) {
      genPromptInput.value = JSON.stringify(prov.segments, null, 2);
    }

    // Choose optimal camera framing for the selected scenario
    if (scenarioId === "test2_sit_chair") setCameraPreset("chair");
    else if (scenarioId === "test3_lie_bed") setCameraPreset("bed");
    else if (scenarioId === "test4_phone_call" || scenarioId === "test5_laptop_typing") setCameraPreset("desk");
    else if (scenarioId === "test6_multi_conversation") setCameraPreset("conversation");
    else setCameraPreset("overview");

    evaluateFrame(0);
    if (window.__KIMODO_STUDIO__) {
      window.__KIMODO_STUDIO__.currentScenarioId = currentScenarioId;
      window.__KIMODO_STUDIO__.currentMode = currentMode;
    }
  };

  // Build real GenerationRequest payload reflecting current UI + 3D TransformControls gizmo positions
  const buildCloudGenerationPayload = (): Record<string, unknown> => {
    let segments = [
      { prompt: "A person walks forward toward the desk and reaches out with their right hand.", duration_sec: 3.0, start_sec: 0.0 },
    ];
    try {
      const parsed = JSON.parse(genPromptInput.value);
      if (Array.isArray(parsed) && parsed.length > 0) {
        segments = parsed;
      }
    } catch {
      const text = genPromptInput.value.trim() || "A person walks forward naturally.";
      segments = [{ prompt: text, duration_sec: 3.0, start_sec: 0.0 }];
    }

    const phonePos = props.gizmoTargets.right_hand_phone.position;
    const kbLeftPos = props.gizmoTargets.left_hand_kb.position;
    const kbRightPos = props.gizmoTargets.right_hand_kb.position;
    const chairPos = props.gizmoTargets.chair_seat.position;

    const isSmplx = genModelSelect.value === "smplx";
    return {
      scenario_id: currentScenarioId,
      model_variant: genModelSelect.value,
      fps: 30,
      seed: parseInt(genSeedInput.value, 10) || 42,
      num_samples: 1,
      diffusion_steps: parseInt(genStepsInput.value, 10) || 100,
      cfg_weight: parseFloat(genCfgInput.value) || 2.0,
      enable_foot_skate_cleanup: true,
      segments,
      constraints: isSmplx
        ? undefined
        : {
            end_effectors: [
              {
                joint: "right_hand",
                start_frame: 30,
                end_frame: 50,
                frame_step: 5,
                position: [Number(phonePos.x.toFixed(4)), Number(phonePos.y.toFixed(4)), Number(phonePos.z.toFixed(4))],
              },
              {
                joint: "left_hand",
                start_frame: 30,
                end_frame: 50,
                frame_step: 5,
                position: [Number(kbLeftPos.x.toFixed(4)), Number(kbLeftPos.y.toFixed(4)), Number(kbLeftPos.z.toFixed(4))],
              },
            ],
            full_body_keyframes: [
              {
                frame: 40,
                pelvis_pos: [Number(chairPos.x.toFixed(4)), Number(chairPos.y.toFixed(4)), Number(chairPos.z.toFixed(4))],
                pelvis_yaw: 3.14159,
                posture: "sitting",
                hand_targets: {
                  right_hand: [Number(kbRightPos.x.toFixed(4)), Number(kbRightPos.y.toFixed(4)), Number(kbRightPos.z.toFixed(4))],
                },
              },
            ],
          },
    };
  };

  // Wire UI Controls
  scenarioSelect.addEventListener("change", () => {
    loadScenario(scenarioSelect.value, "vrm_json").catch((err) => {
      jobLogBox.textContent = `Erreur chargement scénario: ${err}`;
    });
  });

  btnReloadScenario.addEventListener("click", () => {
    loadScenario(scenarioSelect.value, "vrm_json").catch((err) => {
      jobLogBox.textContent = `Erreur: ${err}`;
    });
  });

  btnLoadBvhMode.addEventListener("click", () => {
    loadScenario(scenarioSelect.value, "bvh").catch((err) => {
      jobLogBox.textContent = `Erreur BVH: ${err}`;
    });
  });

  btnResetPose.addEventListener("click", () => {
    isPlaying = false;
    btnPlayPause.textContent = "Play";
    retargeter.resetToTPose(slotA, 0, 0);
    if (slotB.vrm.scene.visible) {
      retargeter.resetToTPose(slotB, 0.8, 0);
    }
    renderer.render(scene, camera);
  });

  const profileJsonTextarea = document.getElementById("profile-json-textarea") as HTMLTextAreaElement | null;

  const switchAvatarModel = async (vrmUrl: string): Promise<FrameTelemetry | null> => {
    const loaded = await loadVrmAvatar(vrmUrl);
    scene.remove(slotA.vrm.scene);
    slotA.collisionRig.dispose();
    slotA.vrm = loaded.vrm;
    slotA.restHipsY = loaded.restHipsY;
    slotA.restFootY = loaded.restFootY;
    slotA.collisionRig = createAvatarCollisionRig("avatar_a", loaded.vrm, props.physicsWorld, scene);
    scene.add(slotA.vrm.scene);
    currentAvatarUrl = vrmUrl;
    if (avatarModelSelect) avatarModelSelect.value = vrmUrl;
    if (window.__KIMODO_STUDIO__) {
      window.__KIMODO_STUDIO__.currentAvatarUrl = currentAvatarUrl;
    }
    const tel = evaluateFrame(currentFrameInt);
    const hasUpperChest = !tel?.avatarMorphologyA?.missingBones.includes("upperChest");
    jobLogBox.textContent = `Avatar VRM actif: ${vrmUrl} (HipsY=${loaded.restHipsY.toFixed(3)}m, UpperChest=${hasUpperChest ? "Oui" : "Non"}).`;
    return tel;
  };

  const setV2InteractionMode = (mode: V2InteractionModeId): FrameTelemetry | null => {
    interactionController.v2Mode = mode;
    if (v2ModeSelect) v2ModeSelect.value = mode;
    if (mode === "studio_project_cEIXddIdtFI_short") {
      totalFrames = 849;
      timelineSlider.max = "848";
      currentFrameFloat = 0;
      currentFrameInt = 0;
    } else if (slotA.motion) {
      totalFrames = Math.max(1, slotA.motion.metadata.n_frames);
      timelineSlider.max = String(totalFrames - 1);
      if (currentFrameInt >= totalFrames) {
        currentFrameFloat = 0;
        currentFrameInt = 0;
      }
      camera.up.set(0, 1, 0);
    }
    if (isStudioShowcaseMode(mode) && mode !== "studio_project_cEIXddIdtFI_short") {
      camera.fov = 38;
      camera.updateProjectionMatrix();
      if (mode === "studio_case32_scene3_emma") {
        camera.position.set(0.0, 1.05, 2.05);
        orbit.target.set(0.0, 0.55, 0.0);
      } else if (mode === "studio_case32_scene2_leo") {
        camera.position.set(0.0, 1.38, 2.15);
        orbit.target.set(0.0, 0.88, 0.15);
      } else if (mode === "studio_herytstory_surfaces") {
        camera.position.set(0.0, 1.48, 2.35);
        orbit.target.set(0.0, 0.85, 0.20);
      } else {
        camera.position.set(0.0, 1.42, 2.15);
        orbit.target.set(0.0, 1.15, 0.0);
      }
      orbit.update();
    } else if (
      mode !== "auto_scenario" &&
      mode !== "studio_project_cEIXddIdtFI_short" &&
      currentScenarioId !== "test4_phone_call" &&
      currentScenarioId !== "test6_multi_conversation"
    ) {
      if (mode === "v2_sheet_transfer" || mode === "edge_handover_timeout") {
        setCameraPreset("conversation");
      } else {
        setCameraPreset("desk");
      }
    }
    return evaluateFrame(currentFrameInt);
  };

  const focusCameraOnHand = (side: "left" | "right" | "auto" = "auto"): void => {
    const chosenSide = side === "auto" ? "right" : side;
    const basis = computeAnatomicalPalmBasis(slotA.vrm, chosenSide);
    const handNode = slotA.vrm.humanoid.getNormalizedBoneNode(chosenSide === "right" ? "rightHand" : "leftHand");
    if (!basis || !handNode) return;
    const qHandWorld = new THREE.Quaternion();
    const pHandWorld = new THREE.Vector3();
    handNode.getWorldQuaternion(qHandWorld);
    handNode.getWorldPosition(pHandWorld);
    const target = basis.gripCenterLocal.clone().applyQuaternion(qHandWorld).add(pHandWorld);
    const sideOffset = chosenSide === "right" ? -0.30 : 0.30;
    const camPos = target.clone().add(new THREE.Vector3(sideOffset, 0.10, -0.18));
    camera.fov = 28;
    camera.updateProjectionMatrix();
    camera.position.copy(camPos);
    orbit.target.copy(target);
    const prevDamping = orbit.enableDamping;
    orbit.enableDamping = false;
    orbit.update();
    orbit.enableDamping = prevDamping;
    renderer.render(scene, camera);
  };

  const exportObjectProfileJson = (objectId?: string): string => {
    const id = objectId ?? lastTelemetry?.interactionV2?.fsmStatus.objectId ?? "smartphone";
    const jsonStr = exportObjectProfileToJson(id);
    if (profileJsonTextarea) {
      profileJsonTextarea.value = jsonStr;
    }
    return jsonStr;
  };

  const importObjectProfileJson = (jsonText: string): InteractableObjectProfile => {
    const prof = importObjectProfileFromJson(jsonText, true);
    interactionController.customObjectId = prof.objectId;
    interactionController.customActionId = prof.defaultAction;
    if (profileJsonTextarea) {
      profileJsonTextarea.value = JSON.stringify(prof, null, 2);
    }
    evaluateFrame(currentFrameInt);
    return prof;
  };

  const computeGraspViaApi = async (
    objectId?: string,
    actionId?: string,
    side: "left" | "right" = "right",
  ): Promise<Record<string, unknown>> => {
    const id = objectId ?? lastTelemetry?.interactionV2?.fsmStatus.objectId ?? "smartphone";
    const prof = getInteractableObjectProfile(id);
    if (!prof) throw new Error(`Object profile '${id}' not found`);
    const act = actionId ?? prof.defaultAction ?? "call_ear";
    const avatarProf = interactionController.getOrBuildAvatarProfile(slotA.vrm, "avatar_a", currentAvatarUrl);
    const reqPayload = {
      schema_version: "2.0.0",
      object_id: prof.objectId,
      geometric_family: prof.geometricFamily,
      dimensions_m: prof.dimensionsM,
      is_thin_mesh: Boolean(prof.isThinMesh),
      action: act,
      hand_side: side,
      max_hand_aperture_m: avatarProf.rightHandSpanM,
      arm_reach_m: avatarProf.rightArmReachM,
      shoulder_to_object_dist_m: 0.36,
    };
    const res = await fetch(`${apiBaseUrl}/v1/grasp/compute`.replace("/api/api/", "/api/"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqPayload),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    jobLogBox.textContent = `[Grasp API] ${prof.objectId} (${act}): ${JSON.stringify(data, null, 2)}`;
    return data;
  };

  if (avatarModelSelect) {
    avatarModelSelect.addEventListener("change", () => {
      switchAvatarModel(avatarModelSelect.value).catch((err) => {
        jobLogBox.textContent = `Erreur changement avatar: ${err}`;
      });
    });
  }

  if (v2ModeSelect) {
    v2ModeSelect.addEventListener("change", async () => {
      const mode = v2ModeSelect.value as V2InteractionModeId;
      // Each V2 case is self-sufficient: load the scenario body motion it needs (no manual
      // "open test 6 first" step). Desk cases -> test 4, A -> B handover -> test 6.
      const isHandover = mode === "v2_sheet_transfer" || mode === "edge_handover_timeout";
      const deskScenarios = ["test4_phone_call", "test5_laptop_typing", "test6_multi_conversation"];
      let needed: string | null = null;
      if (isHandover) {
        if (currentScenarioId !== "test6_multi_conversation") needed = "test6_multi_conversation";
      } else if (mode !== "auto_scenario" && !isStudioShowcaseMode(mode) && !deskScenarios.includes(currentScenarioId)) {
        needed = "test4_phone_call";
      }
      if (needed) {
        try {
          await loadScenario(needed, currentMode);
        } catch (err) {
          jobLogBox.textContent = `Erreur chargement scénario ${needed}: ${err}`;
        }
      }
      setV2InteractionMode(mode);
    });
  }

  if (btnCameraHandCloseup) {
    btnCameraHandCloseup.addEventListener("click", () => {
      focusCameraOnHand("auto");
    });
  }

  if (btnExportProfileJson) {
    btnExportProfileJson.addEventListener("click", () => {
      try {
        const jsonStr = exportObjectProfileJson();
        const objId = lastTelemetry?.interactionV2?.fsmStatus.objectId ?? "smartphone";
        jobLogBox.textContent = `Profil JSON exporté (${objId}_profile_v2.json, ${jsonStr.length} octets).`;
      } catch (err) {
        jobLogBox.textContent = `Erreur export JSON: ${err}`;
      }
    });
  }

  if (btnImportProfileJson) {
    btnImportProfileJson.addEventListener("click", () => {
      try {
        const txt = profileJsonTextarea?.value.trim() || exportObjectProfileJson("smartphone");
        const prof = importObjectProfileJson(txt);
        jobLogBox.textContent = `Profil JSON appliqué: ${prof.objectId} (${prof.supportedActions.length} actions).`;
      } catch (err) {
        jobLogBox.textContent = `Erreur import JSON: ${err}`;
      }
    });
  }

  if (btnComputeGraspApi) {
    btnComputeGraspApi.addEventListener("click", () => {
      computeGraspViaApi().catch((err) => {
        jobLogBox.textContent = `Erreur /api/v1/grasp/compute: ${err}`;
      });
    });
  }

  vrmFileInput.addEventListener("change", async () => {
    const file = vrmFileInput.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    try {
      const loaded = await loadVrmAvatar(blobUrl);
      scene.remove(slotA.vrm.scene);
      slotA.collisionRig.dispose();
      slotA.vrm = loaded.vrm;
      slotA.restHipsY = loaded.restHipsY;
      slotA.restFootY = loaded.restFootY;
      slotA.collisionRig = createAvatarCollisionRig("avatar_a", loaded.vrm, props.physicsWorld, scene);
      scene.add(slotA.vrm.scene);
      evaluateFrame(currentFrameInt);
      jobLogBox.textContent = `Avatar VRM local chargé (${file.name}, HipsY=${loaded.restHipsY.toFixed(3)}m).`;
    } catch (err) {
      jobLogBox.textContent = `Erreur chargement VRM: ${err}`;
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  });

  btnPlayPause.addEventListener("click", () => {
    isPlaying = !isPlaying;
    btnPlayPause.textContent = isPlaying ? "Pause" : "Play";
  });

  btnStepPrev.addEventListener("click", () => {
    isPlaying = false;
    btnPlayPause.textContent = "Play";
    const nextF = (currentFrameInt - 1 + totalFrames) % totalFrames;
    currentFrameFloat = nextF;
    evaluateFrame(nextF);
  });

  btnStepNext.addEventListener("click", () => {
    isPlaying = false;
    btnPlayPause.textContent = "Play";
    const nextF = (currentFrameInt + 1) % totalFrames;
    currentFrameFloat = nextF;
    evaluateFrame(nextF);
  });

  speedSelect.addEventListener("change", () => {
    playbackSpeed = parseFloat(speedSelect.value) || 1.0;
  });

  timelineSlider.addEventListener("input", () => {
    isPlaying = false;
    btnPlayPause.textContent = "Play";
    const f = parseInt(timelineSlider.value, 10) || 0;
    currentFrameFloat = f;
    evaluateFrame(f);
  });

  for (const chk of [
    chkDebugSkeleton,
    chkTrajectory,
    chkIkEnabled,
    chkCollisionEnabled,
    chkDebugColliders,
    chkDebugHands,
  ]) {
    if (chk) {
      chk.addEventListener("change", () => evaluateFrame(currentFrameInt));
    }
  }

  let plannedCloudPayload: Record<string, unknown> | null = null;

  genPromptInput.addEventListener("input", () => {
    plannedCloudPayload = null;
  });

  scenarioSelect.addEventListener("change", () => {
    plannedCloudPayload = null;
  });

  const runAutonomousPlan = async (): Promise<boolean> => {
    const instruction = plannerInstructionInput?.value.trim() || "";
    if (!instruction) {
      jobLogBox.textContent = "Entrez une instruction pour le planificateur autonome.";
      return false;
    }
    const avatarPos = slotA.vrm ? slotA.vrm.scene.position.toArray() : [0, 0, 1.5];
    const avatarYaw = slotA.vrm ? slotA.vrm.scene.rotation.y : Math.PI;
    jobLogBox.textContent = `[Planner] Planification en cours pour: "${instruction}"...`;
    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instruction,
          model_variant: genModelSelect.value === "smplx" ? "smplx" : "soma",
          diffusion_steps: Number(genStepsInput.value) || 100,
          cfg_weight: Number(genCfgInput.value) || 2.0,
          seed: Number(genSeedInput.value) || 42,
          scene: {
            avatar_position: avatarPos,
            avatar_yaw: avatarYaw,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        jobLogBox.textContent = `[Planner HTTP ${res.status}] ${JSON.stringify(data.detail || data, null, 2)}`;
        return false;
      }
      plannedCloudPayload = data.kimodo_request as Record<string, unknown>;
      genPromptInput.value = JSON.stringify(data.kimodo_request.segments, null, 2);
      const stepsSummary = (data.symbolic_plan?.steps || [])
        .map((s: { kind: string; target_object?: string; duration_sec: number }) =>
          `${s.kind}${s.target_object ? `(${s.target_object})` : ""}[${s.duration_sec}s]`,
        )
        .join(" → ");
      jobLogBox.textContent =
        `[Planner:${data.planner_source}${data.llm_model ? ` ${data.llm_model} ${data.llm_latency_ms}ms` : ""}] ` +
        `${stepsSummary}\nKeyframes éparses: ${data.sparse_keyframe_count} · Segments: ${data.kimodo_request.segments.length}`;
      return true;
    } catch (err) {
      jobLogBox.textContent = `[Planner Erreur réseau] ${err}`;
      return false;
    }
  };

  btnPlanLlm?.addEventListener("click", () => {
    void runAutonomousPlan();
  });

  btnPlanAndRun?.addEventListener("click", async () => {
    const ok = await runAutonomousPlan();
    if (ok) {
      btnGenerateCloud.click();
    }
  });

  btnGenerateCloud.addEventListener("click", async () => {
    const payload = plannedCloudPayload ?? buildCloudGenerationPayload();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const manualTok = apiTokenInput.value.trim();
    if (manualTok) {
      headers["Authorization"] = `Bearer ${manualTok}`;
    }
    jobLogBox.textContent = `[Modal L4] Envoi POST ${apiBaseUrl}/api/v1/jobs/generate ...`;
    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/jobs/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        jobLogBox.textContent = `[HTTP ${res.status}] ${JSON.stringify(data.detail || data, null, 2)}`;
        return;
      }
      const jobId = data.job_id;
      jobLogBox.textContent = `Job ${jobId} créé (status=${data.status}). Polling GPU L4...`;
      while (true) {
        await new Promise((r) => setTimeout(r, 2000));
        const stRes = await fetch(`${apiBaseUrl}/api/v1/jobs/${jobId}`);
        const stData = await stRes.json();
        jobLogBox.textContent = (stData.logs || []).join("\n") || `Status: ${stData.status}`;
        if (stData.status === "completed") {
          const vrmRes = await fetch(`${apiBaseUrl}/api/v1/jobs/${jobId}/download/vrm_json`);
          const vrmJson = (await vrmRes.json()) as VrmMotionData;
          slotA.motion = vrmJson;
          totalFrames = vrmJson.metadata.n_frames;
          timelineSlider.max = String(totalFrames - 1);
          retargeter.rebuildTrajectoryLine(slotA);
          setV2InteractionMode("auto_scenario");
          evaluateFrame(0);
          isPlaying = true;
          btnPlayPause.textContent = "Pause";
          break;
        }
        if (stData.status === "failed") {
          jobLogBox.textContent += `\nERREUR: ${stData.error}`;
          break;
        }
      }
    } catch (err) {
      jobLogBox.textContent = `Erreur réseau API: ${err}`;
    }
  });

  // Load Scenarios Manifest & Check Backend Health
  try {
    const manRes = await fetch("/test_outputs/scenarios_manifest.json");
    if (manRes.ok) {
      manifest = (await manRes.json()) as ScenariosManifest;
      scenarioSelect.innerHTML = manifest.scenarios
        .map((s) => `<option value="${s.scenario_id}">${s.title}</option>`)
        .join("");
      if (manifest.swagger_url) {
        swaggerLink.href = manifest.swagger_url;
      }
      await loadScenario(manifest.scenarios[0].scenario_id, "vrm_json");
      const urlParams = new URLSearchParams(window.location.search);
      const urlProject = urlParams.get("project");
      const urlMotion = urlParams.get("motion");
      if (urlProject) {
        setV2InteractionMode("studio_project_cEIXddIdtFI_short");
        isPlaying = true;
        btnPlayPause.textContent = "Pause";
      } else if (urlMotion && urlMotion.startsWith("/test_outputs/")) {
        const mRes = await fetch(urlMotion);
        if (mRes.ok) {
          const vrmJson = (await mRes.json()) as VrmMotionData;
          slotA.motion = vrmJson;
          totalFrames = vrmJson.metadata.n_frames;
          timelineSlider.max = String(totalFrames - 1);
          retargeter.rebuildTrajectoryLine(slotA);
          setV2InteractionMode("auto_scenario");
          currentFrameFloat = 0;
          evaluateFrame(0);
          isPlaying = true;
          btnPlayPause.textContent = "Pause";
          jobLogBox.textContent = `[Planner Demo] Chargé ${urlMotion} (${totalFrames} frames)`;
        }
      }
    }
  } catch (err) {
    jobLogBox.textContent = `Manifest non trouvé: ${err}`;
  }

  // Probe /api/health (or manifest.api_url/health)
  const checkBackendHealth = async () => {
    const candidates = ["/api/health"];
    if (manifest?.api_url) {
      candidates.push(`${manifest.api_url}/health`);
    }
    for (const url of candidates) {
      try {
        const r = await fetch(url);
        if (!r.ok) continue;
        const h = await r.json();
        if (url.startsWith("http")) {
          apiBaseUrl = manifest!.api_url;
        }
        const gpuName = h.gpu?.gpu_name || "NVIDIA L4";
        const vramMb = h.gpu?.nvidia_smi?.memory_used_mb ?? h.gpu?.vram_allocated_mb ?? 0;
        healthPill.className = "pill pill-ok";
        healthPill.textContent = `${gpuName} · VRAM ${Math.round(vramMb)} MB · SOMA Actif`;

        const smplxCap = h.model_capabilities?.smplx;
        if (smplxCap && !smplxCap.available) {
          smplxPill.className = "pill pill-warn";
          smplxPill.textContent = "SMPL-X: Non disponible (HF Gated 403)";
          smplxPill.title = smplxCap.reason || "";
        } else if (smplxCap?.available) {
          smplxPill.className = "pill pill-ok";
          smplxPill.textContent = smplxCap.loaded_on_gpu
            ? "SMPL-X: Actif (22 os)"
            : "SMPL-X: Disponible (22 os)";
          smplxPill.title = "Kimodo-SMPLX-RP-v1 (smplx22) autorisé et disponible sur Modal";
          const smplxOpt = genModelSelect.querySelector('option[value="smplx"]');
          if (smplxOpt) {
            smplxOpt.textContent = "Kimodo-SMPLX-RP-v1 (smplx22 — Actif)";
          }
        }
        return;
      } catch {
        // try next candidate
      }
    }
  };
  checkBackendHealth();

  // Expose deterministic test & inspection harness on window.__KIMODO_STUDIO__
  window.__KIMODO_STUDIO__ = {
    ready: true,
    currentScenarioId,
    currentMode,
    currentAvatarUrl,
    loadScenario,
    switchAvatarModel,
    setV2InteractionMode,
    seekToFrame: (frameIdx: number, skipRender = false) => {
      isPlaying = false;
      btnPlayPause.textContent = "Play";
      currentFrameFloat = frameIdx;
      return evaluateFrame(frameIdx, skipRender);
    },
    setPlaying: (playing: boolean) => {
      isPlaying = playing;
      btnPlayPause.textContent = isPlaying ? "Pause" : "Play";
    },
    resetToTPose: () => {
      isPlaying = false;
      btnPlayPause.textContent = "Play";
      retargeter.resetToTPose(slotA, 0, 0);
      if (slotB.vrm.scene.visible) {
        retargeter.resetToTPose(slotB, 0.8, 0);
      }
      renderer.render(scene, camera);
    },
    getTelemetry: () => lastTelemetry,
    getPayloadPreview: () => buildCloudGenerationPayload(),
    setGizmoPosition: (targetKey: string, x: number, y: number, z: number) => {
      const m = props.gizmoTargets[targetKey];
      if (m) {
        m.position.set(x, y, z);
        gizmoTargetSelect.value = targetKey;
        updateGizmoBinding();
        evaluateFrame(currentFrameInt);
      }
    },
    setCameraPreset,
    setCameraLookAt: (px: number, py: number, pz: number, tx: number, ty: number, tz: number, fov = 34) => {
      camera.fov = fov;
      camera.updateProjectionMatrix();
      camera.position.set(px, py, pz);
      orbit.target.set(tx, ty, tz);
      const prevDamping = orbit.enableDamping;
      orbit.enableDamping = false;
      orbit.update();
      orbit.enableDamping = prevDamping;
      renderer.render(scene, camera);
    },
    focusCameraOnHand,
    setCollisionEnabled: (enabled: boolean) => {
      if (chkCollisionEnabled) {
        chkCollisionEnabled.checked = enabled;
      }
      return evaluateFrame(currentFrameInt);
    },
    setDebugColliders: (visible: boolean) => {
      if (chkDebugColliders) {
        chkDebugColliders.checked = visible;
      }
      return evaluateFrame(currentFrameInt);
    },
    setDebugHands: (visible: boolean) => {
      if (chkDebugHands) {
        chkDebugHands.checked = visible;
      }
      return evaluateFrame(currentFrameInt);
    },
    exportObjectProfileJson,
    importObjectProfileJson,
    computeGraspViaApi,
    _debug: {
      THREE,
      scene,
      camera,
      orbit,
      renderer,
      slotA,
      slotB,
      props,
      retargeter,
      interactionController,
      handDebugVisualizer,
      phalangeDebugVisualizer,
      pluggableGraspGenerator: getPluggableGraspGenerator(),
      interactionApi,
      loadVrmAvatar,
      GLTFLoader,
      v2Api: {
        solveSingleHandObjectInteraction,
        solveTwoHandGamepadInteraction,
        solveInterAvatarSheetTransfer,
        solveDeskButtonPressInteraction,
        solveDiscreteKeyboardTypingInteraction,
        buildAvatarInteractionProfile,
        computeAnatomicalPalmBasis,
        BUILTIN_OBJECT_PROFILES,
      },
    },
  };

  // Main Animation Loop
  orbit.addEventListener("change", () => {
    if (!isPlaying) {
      renderer.render(scene, camera);
    }
  });

  let lastTime = performance.now();
  const animate = (now: number) => {
    requestAnimationFrame(animate);
    const dt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;

    if (isPlaying && slotA.motion) {
      const isCeix = interactionController.v2Mode === "studio_project_cEIXddIdtFI_short";
      if (!isCeix || !studioShowcase?.ceixStage.autoDirectorCamera) {
        orbit.update();
      }
      const fps = isCeix ? 24 : slotA.motion.metadata.fps || 30;
      currentFrameFloat = (currentFrameFloat + dt * fps * playbackSpeed) % totalFrames;
      const nextInt = Math.floor(currentFrameFloat);
      if (nextInt !== currentFrameInt) {
        evaluateFrame(nextInt);
      }
    }
  };
  requestAnimationFrame(animate);
}

bootstrapStudio().catch((err) => {
  console.error("Fatal error initializing Kimodo VRM Studio:", err);
});
