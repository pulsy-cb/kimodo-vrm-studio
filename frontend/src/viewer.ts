import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mountAgentScenarioTimeline } from "./agentTimeline";
import { createAvatarCollisionRig } from "./collisionSystem";
import { InteractionController } from "./interactionController";
import { type AvatarSlot, KimodoVRMRetargeter, loadVrmAvatar } from "./retargeter";
import { createStudioRoomAndPhysics, type StudioProps } from "./sceneProps";
import type { FrameTelemetry, VrmMotionData } from "./types";

const DEFAULT_VRM_URL = "/models/VRM1_Constraint_Twist_Sample.vrm";
const DEFAULT_MOTION_URL = "/test_outputs/planned_live_demo.json";
const FALLBACK_MOTION_URL = "/test_outputs/test4_phone_call.json";

declare global {
  interface Window {
    __KIMODO_VIEWER__?: {
      ready: boolean;
      seekToFrame: (frameIdx: number) => FrameTelemetry | null;
      setPlaying: (playing: boolean) => void;
      loadMotionJson: (vrmJson: VrmMotionData, label?: string) => void;
      setCamera: (preset: string) => void;
      getState: () => {
        totalFrames: number;
        currentFrame: number;
        label: string;
        lastTelemetry: FrameTelemetry | null;
      };
    };
  }
}

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById("viewer-canvas") as HTMLCanvasElement;
  const titleEl = document.getElementById("viewer-title") as HTMLElement;
  const dropOverlay = document.getElementById("drop-overlay") as HTMLElement;
  const btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
  const timelineSlider = document.getElementById("timeline-slider") as HTMLInputElement;
  const frameReadout = document.getElementById("frame-readout") as HTMLElement;
  const speedSelect = document.getElementById("speed-select") as HTMLSelectElement;
  const vrmSelect = document.getElementById("vrm-select") as HTMLSelectElement;
  const jsonFileInput = document.getElementById("json-file-input") as HTMLInputElement;
  const vrmFileInput = document.getElementById("vrm-file-input") as HTMLInputElement;
  const promptInput = document.getElementById("viewer-prompt-input") as HTMLInputElement;
  const stepsSelect = document.getElementById("viewer-steps-select") as HTMLSelectElement;
  const btnGo = document.getElementById("btn-viewer-go") as HTMLButtonElement;
  const statusEl = document.getElementById("viewer-status") as HTMLElement;

  const setStatus = (msg: string) => {
    if (!msg) {
      statusEl.classList.remove("visible");
      statusEl.textContent = "";
    } else {
      statusEl.textContent = msg;
      statusEl.classList.add("visible");
    }
  };

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b101b);
  scene.fog = new THREE.FogExp2(0x0b101b, 0.03);

  const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.05, 80);
  camera.position.set(1.9, 1.55, 2.3);

  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.07;
  orbit.target.set(0.15, 0.92, -0.55);
  orbit.update();

  scene.add(new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.9));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.85);
  keyLight.position.set(3.5, 5.5, 3.0);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 20;
  keyLight.shadow.camera.left = -4;
  keyLight.shadow.camera.right = 4;
  keyLight.shadow.camera.top = 4;
  keyLight.shadow.camera.bottom = -4;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.65);
  rimLight.position.set(-3.0, 2.5, -3.5);
  scene.add(rimLight);

  const props: StudioProps = await createStudioRoomAndPhysics(scene);

  const loaded = await loadVrmAvatar(DEFAULT_VRM_URL);
  scene.add(loaded.vrm.scene);

  const debugSkeletonGroup = new THREE.Group();
  debugSkeletonGroup.visible = false;
  scene.add(debugSkeletonGroup);

  const trajectoryLine = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
    new THREE.LineBasicMaterial({ color: 0x38bdf8 }),
  );
  trajectoryLine.visible = false;
  scene.add(trajectoryLine);

  const slotA: AvatarSlot = {
    id: "avatar_a",
    vrm: loaded.vrm,
    restHipsY: loaded.restHipsY,
    restFootY: loaded.restFootY,
    motion: null,
    debugSkeletonGroup,
    trajectoryLine,
    collisionRig: createAvatarCollisionRig("avatar_a", loaded.vrm, props.physicsWorld, scene),
  };

  const retargeter = new KimodoVRMRetargeter();
  const interactionController = new InteractionController();
  const dynamicProps: THREE.Object3D[] = [];
  const BUILTIN_OBJECTS = new Set([
    "smartphone",
    "laptop",
    "chair",
    "bed",
    "mug",
    "gamepad",
    "sheet",
    "desk_button",
    "custom",
    "custom_prop",
  ]);

  const syncDynamicPropsFromMotion = (vrmJson: VrmMotionData): void => {
    for (const prev of dynamicProps) {
      scene.remove(prev);
    }
    dynamicProps.length = 0;

    const spawnDynamicProp = (
      id: string,
      pos: [number, number, number],
      isPinch: boolean,
    ): void => {
      let propObj: THREE.Object3D;
      if (isPinch || /banknote|billet|bill|note|money|card/i.test(id)) {
        const group = new THREE.Group();
        const base = new THREE.Mesh(
          new THREE.BoxGeometry(0.16, 0.004, 0.075),
          new THREE.MeshStandardMaterial({ color: 0x22c55e, roughness: 0.65, metalness: 0.05 }),
        );
        base.castShadow = true;
        base.receiveShadow = true;
        const inner = new THREE.Mesh(
          new THREE.BoxGeometry(0.135, 0.0045, 0.055),
          new THREE.MeshStandardMaterial({ color: 0xdcfce7, roughness: 0.7 }),
        );
        const emblem = new THREE.Mesh(
          new THREE.BoxGeometry(0.036, 0.005, 0.036),
          new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.6 }),
        );
        group.add(base, inner, emblem);
        propObj = group;
      } else {
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(0.10, 0.10, 0.10),
          new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.45, metalness: 0.1 }),
        );
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        propObj = mesh;
      }

      propObj.name = id;
      propObj.position.set(pos[0], pos[1], pos[2]);
      propObj.userData.restPosition = propObj.position.clone();
      propObj.userData.restQuaternion = propObj.quaternion.clone();
      scene.add(propObj);
      dynamicProps.push(propObj);
    };

    const events = vrmJson.interaction_events ?? [];
    const seen = new Set<string>();
    for (const ev of events) {
      const id = ev.target_object;
      if (!id || BUILTIN_OBJECTS.has(id) || seen.has(id)) continue;
      if (ev.type !== "grasp" && ev.type !== "grab" && ev.type !== "touch") continue;
      seen.add(id);
      spawnDynamicProp(id, ev.target_position ?? [0.0, 0.015, 0.0], ev.grip_family === "pinch");
    }

    for (const id of Object.keys(vrmJson.prop_tracks ?? {})) {
      if (!id || BUILTIN_OBJECTS.has(id) || seen.has(id)) continue;
      seen.add(id);
      const track = vrmJson.prop_tracks?.[id];
      const pos = track?.pos?.[0] ?? [0.0, 0.015, 0.0];
      spawnDynamicProp(id, pos, false);
    }
  };

  let isPlaying = true;
  let playbackSpeed = 1.0;
  let currentFrameFloat = 0;
  let currentFrameInt = 0;
  let totalFrames = 1;
  let currentLabel = "Aucune animation";
  let lastTelemetry: FrameTelemetry | null = null;

  const evaluateFrame = (frameIdx: number): FrameTelemetry | null => {
    if (!slotA.motion) {
      renderer.render(scene, camera);
      return null;
    }
    const maxF = Math.max(1, slotA.motion.metadata.n_frames);
    const f = Math.max(0, Math.min(maxF - 1, Math.floor(frameIdx)));
    currentFrameInt = f;
    timelineSlider.value = String(f);
    const fps = slotA.motion.metadata.fps || 30;
    frameReadout.textContent = `${String(f).padStart(3, "0")} / ${maxF} · ${(f / fps).toFixed(2)}s`;

    retargeter.applyFrame(slotA, f, false);
    lastTelemetry = interactionController.applyFrameInteractions(
      "planned_viewer",
      slotA,
      null,
      f,
      props,
      true,
      true,
      false,
    );
    renderer.render(scene, camera);
    return lastTelemetry;
  };

  const loadMotionJson = (vrmJson: VrmMotionData, label: string): void => {
    slotA.motion = vrmJson;
    syncDynamicPropsFromMotion(vrmJson);
    totalFrames = Math.max(1, vrmJson.metadata.n_frames);
    timelineSlider.max = String(totalFrames - 1);
    currentFrameFloat = 0;
    currentLabel = label;
    const fps = vrmJson.metadata.fps || 30;
    titleEl.textContent = `${label} · ${totalFrames} frames (${(totalFrames / fps).toFixed(1)}s)`;
    isPlaying = true;
    btnPlay.textContent = "Pause";
    evaluateFrame(0);
  };

  const fetchAndLoadMotion = async (url: string): Promise<boolean> => {
    try {
      const res = await fetch(url);
      if (!res.ok) return false;
      const vrmJson = (await res.json()) as VrmMotionData;
      const shortName = url.split("/").pop()?.split("?")[0] || url;
      loadMotionJson(vrmJson, shortName);
      return true;
    } catch {
      return false;
    }
  };

  const switchVrm = async (url: string, label?: string): Promise<void> => {
    const prevPos = slotA.vrm.scene.position.clone();
    scene.remove(slotA.vrm.scene);
    const next = await loadVrmAvatar(url);
    next.vrm.scene.position.copy(prevPos);
    scene.add(next.vrm.scene);
    slotA.vrm = next.vrm;
    slotA.restHipsY = next.restHipsY;
    slotA.restFootY = next.restFootY;
    slotA.collisionRig = createAvatarCollisionRig("avatar_a", next.vrm, props.physicsWorld, scene);
    if (label) {
      titleEl.textContent = `${currentLabel} · ${label}`;
    }
    evaluateFrame(currentFrameInt);
  };

  // Load ?scenario= or ?motion= from URL or default demo
  const urlParams = new URLSearchParams(window.location.search);
  const requestedScenario = urlParams.get("scenario");
  const requestedMotion = urlParams.get("motion");
  if (requestedScenario) {
    await mountAgentScenarioTimeline(
      requestedScenario,
      (f) => {
        isPlaying = false;
        btnPlay.textContent = "Play";
        currentFrameFloat = f;
        evaluateFrame(f);
      },
      async (url, label) => {
        const res = await fetch(url);
        if (res.ok) {
          loadMotionJson((await res.json()) as VrmMotionData, label);
        }
      },
    );
  } else {
    const loadedRequested = requestedMotion ? await fetchAndLoadMotion(requestedMotion) : false;
    if (!loadedRequested) {
      const okDemo = await fetchAndLoadMotion(DEFAULT_MOTION_URL);
      if (!okDemo) {
        await fetchAndLoadMotion(FALLBACK_MOTION_URL);
      }
    }
  }

  btnPlay.addEventListener("click", () => {
    isPlaying = !isPlaying;
    btnPlay.textContent = isPlaying ? "Pause" : "Play";
  });

  window.addEventListener("keydown", (e) => {
    if (e.code === "Space" && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "SELECT") {
      e.preventDefault();
      isPlaying = !isPlaying;
      btnPlay.textContent = isPlaying ? "Pause" : "Play";
    }
  });

  timelineSlider.addEventListener("input", () => {
    isPlaying = false;
    btnPlay.textContent = "Play";
    const f = parseInt(timelineSlider.value, 10) || 0;
    currentFrameFloat = f;
    evaluateFrame(f);
  });

  speedSelect.addEventListener("change", () => {
    playbackSpeed = parseFloat(speedSelect.value) || 1.0;
  });

  vrmSelect.addEventListener("change", () => {
    void switchVrm(vrmSelect.value);
  });

  jsonFileInput.addEventListener("change", async () => {
    const file = jsonFileInput.files?.[0];
    if (!file) return;
    const text = await file.text();
    loadMotionJson(JSON.parse(text) as VrmMotionData, file.name);
  });

  vrmFileInput.addEventListener("change", async () => {
    const file = vrmFileInput.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    await switchVrm(blobUrl, file.name);
  });

  const submitAndPollJob = async (kimodoReq: Record<string, unknown>): Promise<VrmMotionData> => {
    const genRes = await fetch("/api/v1/jobs/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(kimodoReq),
    });
    const genData = await genRes.json();
    if (!genRes.ok) {
      throw new Error(`HTTP ${genRes.status}: ${JSON.stringify(genData.detail || genData)}`);
    }
    const jobId = genData.job_id as string;
    setStatus(`Génération GPU L4 (${jobId})...`);
    while (true) {
      await new Promise((r) => setTimeout(r, 1500));
      const stRes = await fetch(`/api/v1/jobs/${jobId}`);
      const stData = await stRes.json();
      if (stData.status === "completed") {
        const dlRes = await fetch(`/api/v1/jobs/${jobId}/download/vrm_json`);
        if (!dlRes.ok) throw new Error(`Download failed HTTP ${dlRes.status}`);
        return (await dlRes.json()) as VrmMotionData;
      }
      if (stData.status === "failed") {
        throw new Error(stData.error || "Job failed on L4");
      }
    }
  };

  const runAutonomousGenerate = async () => {
    const instruction = promptInput.value.trim();
    if (!instruction) {
      setStatus("Entrez un ordre avant de générer.");
      return;
    }
    btnGo.disabled = true;
    try {
      setStatus("Planification LLM (DeepSeek-V4.1-Flash)...");
      const planRes = await fetch("/api/v1/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instruction,
          diffusion_steps: Number(stepsSelect.value) || 50,
          cfg_weight: 2.0,
          seed: Math.floor(Math.random() * 9000) + 1,
          use_llm: true,
        }),
      });
      const planData = await planRes.json();
      if (!planRes.ok) throw new Error(`Planner HTTP ${planRes.status}`);

      let activeReq = planData.kimodo_request as Record<string, unknown>;
      let vrmJson = await submitAndPollJob(activeReq);

      setStatus("Audit physique (collisions, foot-skate, portée)...");
      const auditRes = await fetch("/api/v1/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vrm_json: vrmJson, original_request: activeReq }),
      });
      let audit = await auditRes.json();

      if (!audit.passed && audit.repaired_request) {
        setStatus("Auto-réparation trajectoire (1/1) → re-génération L4...");
        activeReq = audit.repaired_request as Record<string, unknown>;
        vrmJson = await submitAndPollJob(activeReq);
        const reAuditRes = await fetch("/api/v1/audit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ vrm_json: vrmJson, original_request: activeReq }),
        });
        audit = await reAuditRes.json();
      }

      loadMotionJson(vrmJson, instruction.slice(0, 38));
      const skatePct = ((audit.metrics?.foot_skate_ratio ?? 0) * 100).toFixed(1);
      const colFrames = Math.round(audit.metrics?.collision_frames ?? 0);
      setStatus(
        `Prêt · ${planData.llm_model || planData.planner_source} · Audit: ${audit.passed ? "PASS" : "WARN"} ` +
          `(${colFrames} collisions, foot-skate ${skatePct}%)`,
      );
    } catch (err) {
      setStatus(`Erreur: ${err}`);
    } finally {
      btnGo.disabled = false;
    }
  };

  btnGo.addEventListener("click", () => {
    void runAutonomousGenerate();
  });
  promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void runAutonomousGenerate();
    }
  });

  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropOverlay.classList.add("active");
  });
  window.addEventListener("dragleave", () => {
    dropOverlay.classList.remove("active");
  });
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    dropOverlay.classList.remove("active");
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith(".json")) {
      loadMotionJson(JSON.parse(await file.text()) as VrmMotionData, file.name);
    } else if (file.name.toLowerCase().endsWith(".vrm")) {
      await switchVrm(URL.createObjectURL(file), file.name);
    }
  });

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  window.__KIMODO_VIEWER__ = {
    ready: true,
    seekToFrame: (frameIdx: number) => {
      isPlaying = false;
      btnPlay.textContent = "Play";
      currentFrameFloat = frameIdx;
      return evaluateFrame(frameIdx);
    },
    setPlaying: (playing: boolean) => {
      isPlaying = playing;
      btnPlay.textContent = isPlaying ? "Pause" : "Play";
    },
    loadMotionJson: (vrmJson: VrmMotionData, label = "motion") => {
      loadMotionJson(vrmJson, label);
    },
    setCamera: (preset: string) => {
      const hips = lastTelemetry?.hipsWorldPosA ?? [0, 0.92, -0.55];
      const hx = hips[0], hy = hips[1], hz = hips[2];
      if (preset === "side") {
        camera.position.set(hx + 2.2, hy + 0.35, hz + 0.15);
        orbit.target.set(hx, hy, hz);
      } else if (preset === "top") {
        camera.position.set(hx, hy + 3.4, hz + 0.4);
        orbit.target.set(hx, hy * 0.5, hz);
      } else if (preset === "hand_close") {
        const rh = lastTelemetry?.rightHandWorldPosA ?? [hx, hy, hz];
        camera.position.set(rh[0] + 0.55, rh[1] + 0.25, rh[2] + 0.65);
        orbit.target.set(rh[0], rh[1], rh[2]);
      } else {
        camera.position.set(hx + 1.4, hy + 0.6, hz + 2.1);
        orbit.target.set(hx, hy, hz);
      }
      orbit.update();
      renderer.render(scene, camera);
    },
    getState: () => ({
      totalFrames,
      currentFrame: currentFrameInt,
      label: currentLabel,
      lastTelemetry,
    }),
  };

  let lastTime = performance.now();
  const animate = (now: number) => {
    requestAnimationFrame(animate);
    const dt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;
    orbit.update();

    if (isPlaying && slotA.motion && totalFrames > 1) {
      const fps = slotA.motion.metadata.fps || 30;
      currentFrameFloat = (currentFrameFloat + dt * fps * playbackSpeed) % totalFrames;
      evaluateFrame(Math.floor(currentFrameFloat));
    } else {
      renderer.render(scene, camera);
    }
  };
  requestAnimationFrame(animate);
}

bootstrap().catch((err) => {
  console.error("Viewer bootstrap failed:", err);
  const titleEl = document.getElementById("viewer-title");
  if (titleEl) titleEl.textContent = `Erreur: ${err}`;
});
