/**
 * Interactive 3D Showcase for Studio 32 (Case 32 Scenes 1–3) & Herytstory (Project 41)
 * inside the Kimodo VRM Studio Web UI.
 *
 * Displays the Polyfork rig (left) and the active VRM avatar (right) side-by-side in real time
 * so the user can scrub the timeline, press Play, or orbit the 3D camera in the browser.
 */

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { VRM } from "@pixiv/three-vrm";
import { InteractionSession, type InteractionActionId } from "./interactionApi";
import {
  applyStudioPosture,
  createSlopSmartphoneProp,
  createSlopControllerProp,
  createSlopKeyboardProp,
  createSlopMouseProp,
  createSlopHeadsetProp,
  placeAndSolveCounterHandover,
  placeAndSolveOnStudioSurface,
  placeOnStudioPostureAnchor,
  solveCase32PhoneFrame,
  solveCase32LeoDeskFrame,
  solveCase32EmmaGamingFrame,
  solveStudioNavigationAndInteractionFrame,
  type StudioSetAnchorCatalog,
  type StudioSurfaceAnchor,
} from "./slopStudioAdapter";
import type { V2InteractionModeId } from "./interactionController";
import { ProjectCEIXLiveStage } from "./projectCEIXLiveStage";
import type { FrameTelemetry } from "./types";

export type StudioShowcaseMode =
  | "studio_project_cEIXddIdtFI_short"
  | "studio_case32_scene1_sarah"
  | "studio_case32_scene2_leo"
  | "studio_case32_scene3_emma"
  | "studio_herytstory_surfaces"
  | "studio_walk_street_to_surface"
  | "studio_sleep_and_counter_handover";

export function isStudioShowcaseMode(mode: V2InteractionModeId): mode is StudioShowcaseMode {
  return (
    mode === "studio_project_cEIXddIdtFI_short" ||
    mode === "studio_case32_scene1_sarah" ||
    mode === "studio_case32_scene2_leo" ||
    mode === "studio_case32_scene3_emma" ||
    mode === "studio_herytstory_surfaces" ||
    mode === "studio_walk_street_to_surface" ||
    mode === "studio_sleep_and_counter_handover"
  );
}

interface PolyforkAssetEntry {
  root: THREE.Group;
  session: InteractionSession;
}

export class StudioLiveShowcaseController {
  public readonly group: THREE.Group;
  public readonly ceixStage: ProjectCEIXLiveStage;
  public activeCamera?: THREE.PerspectiveCamera;
  public activeOrbitTarget?: THREE.Vector3;
  private readonly loader = new GLTFLoader();
  private readonly polyforkCache = new Map<string, PolyforkAssetEntry>();
  private readonly loadingPromises = new Map<string, Promise<void>>();
  private vrmSessionCache: { vrm: VRM; session: InteractionSession } | null = null;

  // Sub-groups per showcase mode
  private readonly scene1Group = new THREE.Group();
  private readonly scene2Group = new THREE.Group();
  private readonly scene3Group = new THREE.Group();
  private readonly herytstoryGroup = new THREE.Group();
  private readonly walkGroup = new THREE.Group();
  private readonly sleepHandoverGroup = new THREE.Group();

  // Scene 1 props
  private readonly phonePoly1 = createSlopSmartphoneProp();
  private readonly phoneVrm1 = createSlopSmartphoneProp();

  // Scene 2 props
  private readonly kbPoly2 = createSlopKeyboardProp();
  private readonly mousePoly2 = createSlopMouseProp();
  private readonly hsPoly2 = createSlopHeadsetProp();
  private readonly kbVrm2 = createSlopKeyboardProp();
  private readonly mouseVrm2 = createSlopMouseProp();
  private readonly hsVrm2 = createSlopHeadsetProp();

  // Scene 3 props
  private readonly ctrlPoly3 = createSlopControllerProp();
  private readonly hsPoly3 = createSlopHeadsetProp();
  private readonly ctrlVrm3 = createSlopControllerProp();
  private readonly hsVrm3 = createSlopHeadsetProp();

  // Herytstory props
  private readonly herytPropPoly = createSlopSmartphoneProp();
  private readonly herytPropVrm = createSlopSmartphoneProp();

  // Walk (Step 1) props
  private readonly walkPhonePoly = createSlopSmartphoneProp();
  private readonly walkPhoneVrm = createSlopSmartphoneProp();

  // Counter handover (Step 2) sheet prop
  private readonly handoverSheet = new THREE.Mesh(
    new THREE.BoxGeometry(0.21, 0.004, 0.297),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.5 }),
  );

  private readonly herytReceptionSurface: StudioSurfaceAnchor = {
    id: "shared-reception-surface-counter-0",
    assetId: "reception-desk-3d6913",
    kind: "counter",
    roomName: "Hall de réception",
    surfacePosition: [-0.62, 0.96, 0.56],
    surfaceSpanM: [1.05, 0.48],
    actorPosition: [-0.62, 0.0, 0.0],
    actorHeading: 0,
  };

  private readonly herytCoffeeSurface: StudioSurfaceAnchor = {
    id: "herytstory-house-1-surface-coffee_table-0",
    assetId: "coffee-table-acc698",
    kind: "coffee_table",
    roomName: "Salon boisé",
    surfacePosition: [0.62, 0.44, 0.62],
    surfaceSpanM: [0.92, 0.50],
    actorPosition: [0.62, 0.0, 0.0],
    actorHeading: 0,
  };

  constructor(
    parentScene: THREE.Scene,
    private readonly onAssetReady: () => void,
  ) {
    this.group = new THREE.Group();
    this.group.name = "StudioLiveShowcaseGroup";
    this.group.visible = false;
    parentScene.add(this.group);

    this.scene1Group.add(this.phonePoly1, this.phoneVrm1);
    this.group.add(this.scene1Group);

    // Desk meshes for Scene 2 (Léo Polyfork at x=-0.62, VRM at x=+0.62)
    const deskMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.65 });
    const chairMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.75 });
    for (const x of [-0.62, 0.62]) {
      const top = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.04, 0.54), deskMat);
      top.position.set(x, 0.74, 0.42);
      const seat = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.05, 0.46), chairMat);
      seat.position.set(x, 0.44, 0.0);
      this.scene2Group.add(top, seat);
    }
    this.scene2Group.add(
      this.kbPoly2,
      this.mousePoly2,
      this.hsPoly2,
      this.kbVrm2,
      this.mouseVrm2,
      this.hsVrm2,
    );
    this.group.add(this.scene2Group);

    // Floor cushions for Scene 3 (Emma Polyfork at x=-0.55, VRM at x=+0.55)
    const cushionMat = new THREE.MeshStandardMaterial({ color: 0x3b2f63, roughness: 0.8 });
    for (const x of [-0.55, 0.55]) {
      const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.44, 0.05, 24), cushionMat);
      pad.position.set(x, 0.025, 0.0);
      this.scene3Group.add(pad);
    }
    this.scene3Group.add(this.ctrlPoly3, this.hsPoly3, this.ctrlVrm3, this.hsVrm3);
    this.group.add(this.scene3Group);

    // Herytstory furniture blocks (Reception counter on left, House-1 coffee table + sofa seat on right)
    const counterMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1.05, 0.96, 0.48),
      new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6 }),
    );
    counterMesh.position.set(-0.62, 0.96 * 0.5, 0.56);
    const coffeeMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.92, 0.44, 0.50),
      new THREE.MeshStandardMaterial({ color: 0x7c5836, roughness: 0.65 }),
    );
    coffeeMesh.position.set(0.62, 0.44 * 0.5, 0.62);
    const sofaSeat = new THREE.Mesh(
      new THREE.BoxGeometry(0.85, 0.43, 0.52),
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.8 }),
    );
    sofaSeat.position.set(0.62, 0.43 * 0.5, -0.05);
    this.herytstoryGroup.add(counterMesh, coffeeMesh, sofaSeat, this.herytPropPoly, this.herytPropVrm);
    this.group.add(this.herytstoryGroup);

    // Step 1 (Walk Street -> Door -> Table -> Object) meshes
    const walkTablePoly = new THREE.Mesh(
      new THREE.BoxGeometry(0.85, 0.44, 0.48),
      new THREE.MeshStandardMaterial({ color: 0x7c5836, roughness: 0.65 }),
    );
    walkTablePoly.position.set(-0.62, 0.22, -0.42);
    const walkTableVrm = new THREE.Mesh(
      new THREE.BoxGeometry(0.85, 0.44, 0.48),
      new THREE.MeshStandardMaterial({ color: 0x7c5836, roughness: 0.65 }),
    );
    walkTableVrm.position.set(0.62, 0.22, -0.42);
    this.walkGroup.add(walkTablePoly, walkTableVrm, this.walkPhonePoly, this.walkPhoneVrm);
    this.group.add(this.walkGroup);

    // Step 2 (Sleep Bed + Counter Handover) meshes
    const bedFrame = new THREE.Mesh(
      new THREE.BoxGeometry(1.05, 0.48, 1.95),
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.8 }),
    );
    bedFrame.position.set(-1.35, 0.24, 0.0);
    const islandCounter = new THREE.Mesh(
      new THREE.BoxGeometry(0.95, 0.88, 0.62),
      new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6 }),
    );
    islandCounter.position.set(0.35, 0.44, 0.0);
    this.sleepHandoverGroup.add(bedFrame, islandCounter, this.handoverSheet);
    this.group.add(this.sleepHandoverGroup);

    this.ceixStage = new ProjectCEIXLiveStage(this.group, () => this.onAssetReady());
  }

  public hideAll(): void {
    this.group.visible = false;
    this.ceixStage.hide();
  }

  private ensurePolyforkLoaded(url: string, id: string): PolyforkAssetEntry | null {
    const cached = this.polyforkCache.get(url);
    if (cached) return cached;
    if (!this.loadingPromises.has(url)) {
      const p = this.loader
        .loadAsync(url)
        .then((gltf) => {
          gltf.scene.traverse((obj) => {
            if ((obj as THREE.Mesh).isMesh) {
              obj.castShadow = true;
              obj.receiveShadow = true;
            }
          });
          const session = new InteractionSession(gltf.scene);
          this.polyforkCache.set(url, { root: gltf.scene, session });
          this.group.add(gltf.scene);
          this.onAssetReady();
        })
        .catch((err) => {
          console.error(`Failed to load Polyfork asset ${url}:`, err);
        });
      this.loadingPromises.set(url, p);
    }
    return null;
  }

  private getVrmSession(vrm: VRM): InteractionSession {
    if (!this.vrmSessionCache || this.vrmSessionCache.vrm !== vrm) {
      this.vrmSessionCache = {
        vrm,
        session: new InteractionSession(vrm),
      };
    }
    return this.vrmSessionCache.session;
  }

  public evaluateShowcaseFrame(
    mode: StudioShowcaseMode,
    vrm: VRM,
    frameIdx: number,
    totalFrames: number,
  ): FrameTelemetry {
    this.group.visible = true;
    this.scene1Group.visible = mode === "studio_case32_scene1_sarah";
    this.scene2Group.visible = mode === "studio_case32_scene2_leo";
    this.scene3Group.visible = mode === "studio_case32_scene3_emma";
    this.herytstoryGroup.visible = mode === "studio_herytstory_surfaces";
    this.walkGroup.visible = mode === "studio_walk_street_to_surface";
    this.sleepHandoverGroup.visible = mode === "studio_sleep_and_counter_handover";
    if (mode !== "studio_project_cEIXddIdtFI_short") {
      this.ceixStage.hide();
      vrm.scene.visible = true;
    }

    // Hide all cached Polyfork roots first; enable only the active one
    for (const entry of this.polyforkCache.values()) {
      entry.root.visible = false;
    }

    const vrmSession = this.getVrmSession(vrm);
    let activeSummary = "";
    let rightHandDistM = 0.0;
    let leftHandDistM = 0.0;

    if (mode === "studio_project_cEIXddIdtFI_short") {
      vrm.scene.visible = false;
      const f849 = totalFrames >= 800 ? frameIdx : Math.round((frameIdx / Math.max(1, totalFrames - 1)) * 848);
      const res = this.ceixStage.evaluateFrame(f849, this.activeCamera, this.activeOrbitTarget);
      activeSummary = res.summary;
    } else if (mode === "studio_case32_scene1_sarah") {
      const sarah = this.ensurePolyforkLoaded("/models/polyfork/sarah.glb", "sarah_polyfork");
      const f32 = Math.round((frameIdx / Math.max(1, totalFrames - 1)) * 235);
      if (sarah) {
        sarah.root.visible = true;
        sarah.root.position.set(-0.55, 0, 0);
        sarah.root.rotation.set(0, 0, 0);
        sarah.session.resetPose();
        applyStudioPosture(sarah.session, "standing");
        solveCase32PhoneFrame(sarah.session, this.phonePoly1, f32, { mode: "call_then_shock_view" });
      }
      vrm.scene.position.set(0.55, 0, 0);
      vrm.scene.rotation.set(0, 0, 0);
      vrmSession.resetPose();
      applyStudioPosture(vrmSession, "standing");
      const resVrm = solveCase32PhoneFrame(vrmSession, this.phoneVrm1, f32, { mode: "call_then_shock_view" });
      rightHandDistM = resVrm.primaryHand?.anchorPosErrorM ?? 0;
      activeSummary = `Case32 Scene1 (Sarah Phone: ${f32 < 106 ? "call_ear" : "text_view"})`;
    } else if (mode === "studio_case32_scene2_leo") {
      const leo = this.ensurePolyforkLoaded("/models/polyfork/leo.glb", "leo_polyfork");
      const f32 = Math.round((frameIdx / Math.max(1, totalFrames - 1)) * 260);
      if (leo) {
        leo.root.visible = true;
        leo.root.position.set(-0.62, 0, 0);
        leo.root.rotation.set(0, 0, 0);
        leo.session.resetPose();
        solveCase32LeoDeskFrame(
          leo.session,
          { keyboard: this.kbPoly2, mouse: this.mousePoly2, headset: this.hsPoly2 },
          f32,
          { seatSurfaceYM: 0.46 },
        );
      }
      vrm.scene.position.set(0.62, 0, 0);
      vrm.scene.rotation.set(0, 0, 0);
      vrmSession.resetPose();
      const resVrm = solveCase32LeoDeskFrame(
        vrmSession,
        { keyboard: this.kbVrm2, mouse: this.mouseVrm2, headset: this.hsVrm2 },
        f32,
        { seatSurfaceYM: 0.46 },
      );
      leftHandDistM = resVrm.leftHandToKeyboardErrorM;
      rightHandDistM = resVrm.rightHandToTargetErrorM;
      activeSummary = `Case32 Scene2 (Léo PC Desk: ${resVrm.phase} · boom=${resVrm.boomAngleRad}rad)`;
    } else if (mode === "studio_case32_scene3_emma") {
      const emma = this.ensurePolyforkLoaded("/models/polyfork/emma.glb", "emma_polyfork");
      const f32 = Math.round((frameIdx / Math.max(1, totalFrames - 1)) * 180);
      if (emma) {
        emma.root.visible = true;
        emma.root.position.set(-0.55, 0, 0);
        emma.root.rotation.set(0, 0, 0);
        emma.session.resetPose();
        solveCase32EmmaGamingFrame(
          emma.session,
          { controller: this.ctrlPoly3, headset: this.hsPoly3 },
          f32,
        );
      }
      vrm.scene.position.set(0.55, 0, 0);
      vrm.scene.rotation.set(0, 0, 0);
      vrmSession.resetPose();
      const resVrm = solveCase32EmmaGamingFrame(
        vrmSession,
        { controller: this.ctrlVrm3, headset: this.hsVrm3 },
        f32,
      );
      leftHandDistM = resVrm.secondaryHand?.anchorPosErrorM ?? 0;
      rightHandDistM = resVrm.primaryHand?.anchorPosErrorM ?? 0;
      activeSummary = `Case32 Scene3 (Emma Crossleg: play_two_hands · frame=${f32})`;
    } else if (mode === "studio_walk_street_to_surface") {
      const sarah = this.ensurePolyforkLoaded("/models/polyfork/sarah.glb", "sarah_polyfork");
      const fTimeline = Math.round((frameIdx / Math.max(1, totalFrames - 1)) * 240);
      const makeNavCatalog = (x: number): { catalog: StudioSetAnchorCatalog; surf: StudioSurfaceAnchor } => {
        const surf: StudioSurfaceAnchor = {
          id: `walk-surf-${x}`,
          assetId: "coffee-table-acc698",
          kind: "coffee_table",
          roomName: "Salon",
          surfacePosition: [x, 0.44, -0.42],
          surfaceSpanM: [0.85, 0.48],
          actorPosition: [x, 0.0, 0.14],
          actorHeading: Math.PI,
        };
        const catalog: StudioSetAnchorCatalog = {
          setId: "rennrat-house-1",
          postureAnchors: [],
          surfaceAnchors: [surf],
          navigationAnchors: [
            { id: "sidewalk", kind: "sidewalk", position: [x, 0, 2.4], heading: Math.PI },
            { id: "walkway", kind: "walkway", position: [x, 0, 1.4], heading: Math.PI },
            { id: "entrance", kind: "entrance", position: [x, 0, 0.7], heading: Math.PI },
          ],
        };
        return { catalog, surf };
      };
      if (sarah) {
        sarah.root.visible = true;
        const navPoly = makeNavCatalog(-0.62);
        solveStudioNavigationAndInteractionFrame({
          sessionOrAvatar: sarah.session,
          catalog: navPoly.catalog,
          surfaceAnchor: navPoly.surf,
          objectMesh: this.walkPhonePoly,
          profile: "slop_smartphone",
          action: "call_ear",
          frame: fTimeline,
          walkFrames: 85,
          transitionFrames: 18,
        });
      }
      const navVrm = makeNavCatalog(0.62);
      const resVrm = solveStudioNavigationAndInteractionFrame({
        sessionOrAvatar: vrmSession,
        catalog: navVrm.catalog,
        surfaceAnchor: navVrm.surf,
        objectMesh: this.walkPhoneVrm,
        profile: "slop_smartphone",
        action: "call_ear",
        frame: fTimeline,
        walkFrames: 85,
        transitionFrames: 18,
      });
      rightHandDistM = resVrm.interaction?.primaryHand?.anchorPosErrorM ?? 0;
      activeSummary = `Étape 1 Navigation (${resVrm.phase} · Posture=${resVrm.appliedPosture} · dist=${resVrm.distanceTraveledM.toFixed(2)}m)`;
    } else if (mode === "studio_sleep_and_counter_handover") {
      const sarah = this.ensurePolyforkLoaded("/models/polyfork/sarah.glb", "sarah_polyfork");
      const owner = this.ensurePolyforkLoaded("/models/polyfork/owner.glb", "owner_polyfork");
      const fHandover = Math.round((frameIdx / Math.max(1, totalFrames - 1)) * 180);
      if (sarah) {
        sarah.root.visible = true;
        placeOnStudioPostureAnchor(sarah.session, {
          id: "bed-sleep-showcase",
          action: "sleep",
          position: [-1.35, 0.50, 0.0],
          heading: 0,
        });
      }
      if (owner) {
        owner.root.visible = true;
        const ho = placeAndSolveCounterHandover({
          donorSessionOrAvatar: owner.session,
          receiverSessionOrAvatar: vrmSession,
          surfaceAnchor: {
            id: "counter-handover-showcase",
            assetId: "kitchen-island-47f4c8",
            kind: "counter",
            roomName: "Cuisine ouverte",
            surfacePosition: [0.35, 0.88, 0.0],
            surfaceSpanM: [0.95, 0.62],
            actorPosition: [0.35, 0.0, 0.45],
            actorHeading: Math.PI,
          },
          objectMesh: this.handoverSheet,
          profile: "sheet",
          frame: fHandover,
        });
        rightHandDistM = ho.handover.secondaryHand?.anchorPosErrorM ?? 0;
        activeSummary = `Étape 2 Lit (Sleep) + Comptoir Handover (owner=${ho.handover.owner} · state=${ho.handover.state})`;
      }
    } else {
      const owner = this.ensurePolyforkLoaded("/models/polyfork/owner.glb", "owner_polyfork");
      const items: Array<{ profile: string; action: InteractionActionId }> = [
        { profile: "slop_smartphone", action: "text_view" },
        { profile: "mug", action: "drink_handle" },
        { profile: "water_bottle", action: "drink_vessel" },
        { profile: "book", action: "read_held" },
        { profile: "tv_remote", action: "point_remote" },
      ];
      const idx = Math.floor((frameIdx / Math.max(1, totalFrames)) * items.length) % items.length;
      const chosen = items[idx];
      if (owner) {
        owner.root.visible = true;
        placeAndSolveOnStudioSurface({
          sessionOrAvatar: owner.session,
          surfaceAnchor: this.herytReceptionSurface,
          objectMesh: this.herytPropPoly,
          profile: chosen.profile,
          action: chosen.action,
          frame: 75,
          hand: "right",
        });
      }
      const resVrm = placeAndSolveOnStudioSurface({
        sessionOrAvatar: vrmSession,
        surfaceAnchor: this.herytCoffeeSurface,
        objectMesh: this.herytPropVrm,
        profile: chosen.profile,
        action: chosen.action,
        frame: 75,
        hand: "right",
      });
      rightHandDistM = resVrm.interaction.primaryHand?.anchorPosErrorM ?? 0;
      const nat = resVrm.interaction.anatomicalNaturalness;
      activeSummary = `Herytstory (${chosen.profile}:${chosen.action} · Anatomie=${nat.isNatural ? "OK" : "Corrigée"} TwistMax=${nat.maxArmTwistDeg}°)`;
    }

    const hipsNode = vrm.humanoid.getNormalizedBoneNode("hips");
    const lFootNode = vrm.humanoid.getNormalizedBoneNode("leftFoot");
    const rFootNode = vrm.humanoid.getNormalizedBoneNode("rightFoot");
    const lHandNode = vrm.humanoid.getNormalizedBoneNode("leftHand");
    const rHandNode = vrm.humanoid.getNormalizedBoneNode("rightHand");
    const hipsPos = new THREE.Vector3();
    const lFootPos = new THREE.Vector3();
    const rFootPos = new THREE.Vector3();
    const lHandPos = new THREE.Vector3();
    const rHandPos = new THREE.Vector3();
    hipsNode?.getWorldPosition(hipsPos);
    lFootNode?.getWorldPosition(lFootPos);
    rFootNode?.getWorldPosition(rFootPos);
    lHandNode?.getWorldPosition(lHandPos);
    rHandNode?.getWorldPosition(rHandPos);

    return {
      scenarioId: mode,
      frameIndex: frameIdx,
      totalFrames,
      timeSec: frameIdx / 30,
      avatarCount: 2,
      hipsWorldPosA: [hipsPos.x, hipsPos.y, hipsPos.z],
      leftFootWorldPosA: [lFootPos.x, lFootPos.y, lFootPos.z],
      rightFootWorldPosA: [rFootPos.x, rFootPos.y, rFootPos.z],
      leftHandWorldPosA: [lHandPos.x, lHandPos.y, lHandPos.z],
      rightHandWorldPosA: [rHandPos.x, rHandPos.y, rHandPos.z],
      smartphoneWorldPos: [rHandPos.x, rHandPos.y, rHandPos.z],
      rightHandToPhoneDistM: rightHandDistM,
      leftHandToKeyboardDistM: leftHandDistM,
      rightHandToKeyboardDistM: rightHandDistM,
      smartphoneAttachedToHand: true,
      activeInteractions: [activeSummary, "Polyfork (Gauche) + VRM (Droite)"],
    };
  }
}
