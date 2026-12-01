/**
 * TypeScript interfaces for Kimodo VRM Studio motion payloads, scenarios, and telemetry.
 */

export interface InteractionEvent {
  type: string;
  target_object: string;
  hand?: "left" | "right" | "both" | null;
  start_frame: number;
  end_frame: number;
  target_position?: [number, number, number] | null;
  grip_family?: string | null;
  target_zone?: string | null;
  action?: string | null;
  grasp_plan?: Record<string, unknown> | null;
}

export interface VrmMotionMetadata {
  model_name: string;
  skeleton: string;
  fps: number;
  n_frames: number;
  duration_sec: number;
  coordinate_system: string;
  quaternion_order: string;
  rotation_space: string;
  source_neutral_hips_height_m: number;
  finger_provenance?: string;
  calibration_audit?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

export interface VrmMotionData {
  schema_version: string;
  metadata: VrmMotionMetadata;
  bone_names: string[];
  parent_indices: number[];
  neutral_joints_m: [number, number, number][];
  hips_position: [number, number, number][];
  vrm_humanoid_quats: Record<string, [number, number, number, number][]>;
  source_local_quats?: Record<string, [number, number, number, number][]>;
  source_global_quats?: Record<string, [number, number, number, number][]>;
  tracked_joint_positions_m?: Record<string, [number, number, number][]>;
  foot_contacts?: {
    left_heel: number[];
    left_toe: number[];
    right_heel: number[];
    right_toe: number[];
  };
  interaction_events: InteractionEvent[];
  prop_tracks?: Record<string, PropTrackData>;
}

export interface PropTrackData {
  pos: [number, number, number][];
  quat: [number, number, number, number][];
  state: string[];
}

export interface ScenarioTrackEntry {
  track_id: "avatar_a" | "avatar_b";
  job_id?: string;
  files: {
    bvh: string;
    npz: string;
    vrm_json: string;
  };
  audit?: Record<string, unknown>;
}

export interface ScenarioManifestEntry {
  scenario_id: string;
  title: string;
  description: string;
  avatar_count: number;
  status: string;
  tracks: ScenarioTrackEntry[];
}

export interface ScenariosManifest {
  generated_at: string;
  api_url: string;
  swagger_url: string;
  redoc_url: string;
  model_name: string;
  skeleton: string;
  fps: number;
  scenarios: ScenarioManifestEntry[];
}

export interface CollisionContactPair {
  avatarId: "avatar_a" | "avatar_b";
  bodySegment: string;
  bodyRegion: "root" | "torso" | "head" | "arms" | "legs";
  obstacleId: string;
  signedDistanceM: number;
  penetrationDepthM: number;
  normalWorld: [number, number, number];
  pointOnBodyWorld: [number, number, number];
  pointOnObstacleWorld: [number, number, number];
  intentionalSupport: boolean;
}

export interface CollisionFrameReport {
  collisionEnabled: boolean;
  rawMaxPenetrationM: number;
  resolvedMaxPenetrationM: number;
  rawMeshMaxPenetrationM: number;
  resolvedMeshMaxPenetrationM: number;
  rawPenetratingPairCount: number;
  resolvedPenetratingPairCount: number;
  activeSupportContactCount: number;
  rootDisplacementDeltaM: number;
  correctedRegions: Record<"root" | "torso" | "head" | "arms" | "legs", number>;
  worstRawPair: string | null;
  worstResolvedPair: string | null;
  contacts: CollisionContactPair[];
  diagnostics: string[];
}

import type { InteractionSolverFrameResult } from "./specializedSolvers";

export interface FrameTelemetry {
  scenarioId: string;
  frameIndex: number;
  totalFrames: number;
  timeSec: number;
  avatarCount: number;
  hipsWorldPosA: [number, number, number];
  hipsWorldPosB?: [number, number, number] | null;
  interAvatarDistM?: number | null;
  rightHandWorldPosA: [number, number, number];
  leftHandWorldPosA: [number, number, number];
  leftFootWorldPosA: [number, number, number];
  rightFootWorldPosA: [number, number, number];
  smartphoneWorldPos: [number, number, number];
  smartphoneAttachedToHand: boolean;
  rightHandToPhoneDistM: number;
  leftHandToKeyboardDistM: number;
  rightHandToKeyboardDistM: number;
  activeInteractions: string[];
  collision?: CollisionFrameReport;
  interactionV2?: InteractionSolverFrameResult | null;
  avatarMorphologyA?: {
    avatarId: string;
    modelLabel: string;
    heightM: number;
    hipsRestHeightM: number;
    armReachM: number;
    missingBones: string[];
  };
}
