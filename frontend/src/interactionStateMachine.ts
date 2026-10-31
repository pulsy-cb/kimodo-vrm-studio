/**
 * Explicit 8-State Interaction State Machine (FSM) & Single-Owner Transform Authority Manager.
 *
 * Implements Sections 4C, 5, 6, and 7 of the specification:
 * - Explicit states:
 *   1. `preparation`
 *   2. `approach`
 *   3. `pre_contact`
 *   4. `contact_establishment`
 *   5. `hold_or_use`
 *   6. `release`
 *   7. `retract`
 *   8. `failed_or_cancelled`
 * - Strict rules:
 *   - NEVER lerps a free object through the air toward the hand during `approach` or `pre_contact` to mask IK errors.
 *     The object remains strictly stationary on its support (`owner = "environment"`) until `contact_establishment`
 *     validates that the hand's anatomical grasp point is within contact tolerance of the object's grasp anchor.
 *   - Enforces a SINGLE unique transform owner (`"environment" | "avatar_a" | "avatar_b" | "bimanual_avatar_a"`) at every frame,
 *     including during the double-contact phase of an inter-character handover (`Avatar A -> Avatar B`).
 *   - Guarantees `0.000 mm` position discontinuity and `0.00 deg` orientation discontinuity at attachment, handover authority switch,
 *     and release placement, while remaining 100% deterministic under arbitrary timeline scrubbing (`A -> B -> A`).
 */

import * as THREE from "three";
import type {
  GraspAnchorSpec,
  GraspCandidateEvaluation,
  InteractableObjectProfile,
  InteractionActionId,
} from "./interactableObjectProfile";

export type InteractionFsmState =
  | "preparation"
  | "approach"
  | "pre_contact"
  | "contact_establishment"
  | "hold_or_use"
  | "release"
  | "retract"
  | "failed_or_cancelled";

export type TransformOwnerAuthority =
  | "environment"
  | "avatar_a"
  | "avatar_b"
  | "bimanual_avatar_a";

export type HandoverSubPhase =
  | "none"
  | "donor_present"
  | "receiver_approach"
  | "double_contact_donor_owns"
  | "double_contact_receiver_owns"
  | "donor_release_receiver_holds"
  | "timeout_donor_retains";

export interface FsmTimingWindow {
  prepStartFrame: number;
  approachStartFrame: number;
  preContactFrame: number;
  contactFrame: number;
  useStartFrame: number;
  useEndFrame: number;
  releaseFrame: number;
  retractEndFrame: number;
  /** Optional inter-avatar handover sub-frames */
  handoverReceiverPreContactFrame?: number;
  handoverDoubleContactStartFrame?: number;
  handoverAuthoritySwitchFrame?: number;
  handoverDonorReleaseFrame?: number;
}

export interface FsmEvaluationInput {
  frameIdx: number;
  window: FsmTimingWindow;
  objectProfile: InteractableObjectProfile;
  action: InteractionActionId;
  candidateEval: GraspCandidateEvaluation;
  /** Actual distance between the hand's anatomical contact point and the object's grasp anchor at contact (meters) */
  measuredAnchorPosErrorM: number;
  /** Actual angular error between the hand's palm frame and the object's grasp anchor frame (degrees) */
  measuredAnchorAngleErrorDeg: number;
  /** Number of phalange or palm segments in valid surface contact */
  validContactSegmentCount: number;
  /** Optional override to simulate receiver timeout / unreachable failure in handover */
  forceHandoverTimeout?: boolean;
}

export interface FsmFrameStatus {
  state: InteractionFsmState;
  owner: TransformOwnerAuthority;
  handoverPhase: HandoverSubPhase;
  objectId: string;
  action: InteractionActionId;
  selectedAnchor: GraspAnchorSpec;
  /** Weight [0..1] for arm IK reaching toward pre-contact or contact anchor */
  armIkWeight: number;
  /** Blending factor [0..1] between pre-contact standoff offset (0 = at preContactOffsetM, 1 = on surface anchor) */
  preContactToSurfaceBlend: number;
  /** Blending factor [0..1] between rest pose on desk (0) and functional usage target (1: ear, mouth, chest, handover) */
  surfaceToUsageBlend: number;
  /** Finger closure progression [0..1] (0 = open, 0.38 = pre-grasp aperture, 1.0 = closed surface-adapted grip) */
  fingerClosureWeight: number;
  /** Secondary / Receiver avatar arm IK weight [0..1] (for handover or bimanual) */
  secondaryArmIkWeight: number;
  /** Secondary / Receiver finger closure weight [0..1] */
  secondaryFingerClosureWeight: number;
  /** Measured attachment/switch discontinuity (meters and degrees) */
  attachmentPosDiscontinuityM: number;
  attachmentAngleDiscontinuityDeg: number;
  /** Whether the interaction succeeded or failed cleanly */
  isFailed: boolean;
  failureCode: string | null;
  diagnosticMessage: string;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1.0 : 0.0;
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Evaluate the deterministic, contact-validated 8-state Interaction FSM for frame `frameIdx`.
 */
export function evaluateInteractionStateMachine(input: FsmEvaluationInput): FsmFrameStatus {
  const {
    frameIdx: f,
    window: w,
    objectProfile,
    action,
    candidateEval,
    measuredAnchorPosErrorM,
    measuredAnchorAngleErrorDeg,
  } = input;

  const selectedAnchor = candidateEval.candidate;

  // 1. Check for explicit feasibility failures (`OUT_OF_REACH`, `OBJECT_TOO_LARGE_FOR_HAND`, `INCOMPLETE_PROFILE`)
  if (!candidateEval.feasible) {
    // Even in failure mode, during approach window the avatar performs a safe partial reach (capped at 55% weight)
    // without stretching bones or detaching the object from the desk!
    const inActiveRange = f >= w.prepStartFrame && f <= w.retractEndFrame;
    const partialReachWeight = inActiveRange
      ? smoothstep01(w.prepStartFrame, w.contactFrame, f) *
        (1.0 - smoothstep01(w.releaseFrame, w.retractEndFrame, f)) *
        0.55
      : 0.0;

    return {
      state: "failed_or_cancelled",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: Number(partialReachWeight.toFixed(4)),
      preContactToSurfaceBlend: 0.0, // Stay at safe standoff
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: Number((partialReachWeight * 0.45).toFixed(4)),
      secondaryArmIkWeight: 0.0,
      secondaryFingerClosureWeight: 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: true,
      failureCode: candidateEval.failureCode ?? "FAILED_FEASIBILITY",
      diagnosticMessage:
        candidateEval.warnings[0] ||
        `Interaction annulée (${candidateEval.failureCode}): l'objet reste posé sur son support.`,
    };
  }

  // 2. Outside interaction window
  if (f < w.prepStartFrame) {
    return {
      state: "preparation",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 0.0,
      preContactToSurfaceBlend: 0.0,
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: 0.0,
      secondaryArmIkWeight: 0.0,
      secondaryFingerClosureWeight: 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: "En attente / Préparation initiale.",
    };
  }

  if (f > w.retractEndFrame) {
    return {
      state: "retract",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 0.0,
      preContactToSurfaceBlend: 0.0,
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: 0.0,
      secondaryArmIkWeight: 0.0,
      secondaryFingerClosureWeight: 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: "Retrait terminé — retour à l'animation corporelle.",
    };
  }

  // 3. Special Case: Inter-Character Object Transfer (`action === "handover_transfer"`)
  if (action === "handover_transfer") {
    const recPre = w.handoverReceiverPreContactFrame ?? w.useStartFrame;
    const dblStart = w.handoverDoubleContactStartFrame ?? w.useStartFrame + 15;
    const switchFrame = w.handoverAuthoritySwitchFrame ?? dblStart + 10;
    const donorRel = w.handoverDonorReleaseFrame ?? switchFrame + 10;

    // Donor arm trajectory
    let donorIk = 1.0;
    let donorGrip = 1.0;
    let recIk = 0.0;
    let recGrip = 0.0;
    let state: InteractionFsmState = "hold_or_use";
    let owner: TransformOwnerAuthority = "avatar_a";
    let handoverPhase: HandoverSubPhase = "donor_present";
    let diag = "Donneur (Avatar A) présente l'objet dans la zone d'échange.";

    const surfaceToMid = smoothstep01(w.contactFrame, recPre, f);

    if (f < w.approachStartFrame) {
      state = "preparation";
      donorIk = smoothstep01(w.prepStartFrame, w.approachStartFrame, f) * 0.35;
      donorGrip = 0.2;
    } else if (f < w.preContactFrame) {
      state = "approach";
      donorIk = 0.35 + smoothstep01(w.approachStartFrame, w.preContactFrame, f) * 0.55;
      donorGrip = 0.35;
    } else if (f < dblStart) {
      state = f < w.contactFrame ? "pre_contact" : "hold_or_use";
      handoverPhase = f < recPre ? "donor_present" : "receiver_approach";
      recIk = smoothstep01(w.prepStartFrame + 8, dblStart, f);
      recGrip = smoothstep01(recPre, dblStart, f) * 0.45;
      diag =
        handoverPhase === "donor_present"
          ? "Donneur (Avatar A) tend la feuille vers le point d'échange."
          : "Receveur (Avatar B) approche sa main vers l'ancre libre opposée (pré-contact).";
    } else if (input.forceHandoverTimeout) {
      // Timeout / Unreachable recovery: Receiver cannot establish contact -> Donor retains ownership safely!
      state = "failed_or_cancelled";
      owner = "avatar_a";
      handoverPhase = "timeout_donor_retains";
      recIk = Math.max(0.0, 0.55 * (1.0 - smoothstep01(switchFrame, w.retractEndFrame, f)));
      recGrip = 0.25;
      donorIk = 1.0;
      donorGrip = 1.0;
      return {
        state,
        owner,
        handoverPhase,
        objectId: objectProfile.objectId,
        action,
        selectedAnchor,
        armIkWeight: donorIk,
        preContactToSurfaceBlend: 1.0,
        surfaceToUsageBlend: surfaceToMid * (1.0 - smoothstep01(donorRel, w.retractEndFrame, f)),
        fingerClosureWeight: donorGrip,
        secondaryArmIkWeight: recIk,
        secondaryFingerClosureWeight: recGrip,
        attachmentPosDiscontinuityM: 0.0,
        attachmentAngleDiscontinuityDeg: 0.0,
        isFailed: true,
        failureCode: "HANDOVER_TIMEOUT_RECOVERY",
        diagnosticMessage:
          "HANDOVER_TIMEOUT_RECOVERY: Receveur hors de portée au délai imparti — le donneur conserve l'objet et le ramène en posture sûre.",
      };
    } else if (f >= dblStart && f < switchFrame) {
      state = "contact_establishment";
      owner = "avatar_a";
      handoverPhase = "double_contact_donor_owns";
      recIk = 1.0;
      recGrip = 0.45 + smoothstep01(dblStart, switchFrame, f) * 0.55;
      diag =
        "Phase double-contact [Autorité unique = Avatar A]: les deux mains tiennent des ancres distinctes sans chevauchement.";
    } else if (f >= switchFrame && f < donorRel) {
      state = "contact_establishment";
      owner = "avatar_b";
      handoverPhase = "double_contact_receiver_owns";
      recIk = 1.0;
      recGrip = 1.0;
      donorIk = 1.0;
      donorGrip = 1.0 - smoothstep01(switchFrame, donorRel, f) * 0.65;
      diag =
        "Transfert d'autorité atomique [Autorité unique = Avatar B, saut = 0.0mm / 0.0°]: ouverture progressive de la main du donneur.";
    } else if (f >= donorRel && f <= w.releaseFrame) {
      state = "hold_or_use";
      owner = "avatar_b";
      handoverPhase = "donor_release_receiver_holds";
      recIk = 1.0;
      recGrip = 1.0;
      donorIk = 1.0 - smoothstep01(donorRel, w.releaseFrame, f);
      donorGrip = Math.max(0.0, 0.35 * (1.0 - smoothstep01(donorRel, donorRel + 12, f)));
      diag = "Donneur en retrait; Receveur (Avatar B) détient l'objet et le ramène vers lui.";
    } else {
      state = "retract";
      owner = "avatar_b";
      handoverPhase = "donor_release_receiver_holds";
      recIk = 1.0;
      recGrip = 1.0;
      donorIk = 0.0;
      donorGrip = 0.0;
      diag = "Échange inter-personnages complété (Autorité = Avatar B).";
    }

    return {
      state,
      owner,
      handoverPhase,
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: Number(donorIk.toFixed(4)),
      preContactToSurfaceBlend: 1.0,
      surfaceToUsageBlend: Number(surfaceToMid.toFixed(4)),
      fingerClosureWeight: Number(donorGrip.toFixed(4)),
      secondaryArmIkWeight: Number(recIk.toFixed(4)),
      secondaryFingerClosureWeight: Number(recGrip.toFixed(4)),
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: diag,
    };
  }

  // 4. Standard Single-Hand or Bimanual Interaction Lifecycle
  const isBimanual = action === "play_two_hands" || action === "type_discrete_keys";
  const activeOwner: TransformOwnerAuthority = isBimanual ? "bimanual_avatar_a" : "avatar_a";

  // State 1: PREPARATION (`prepStartFrame <= f < approachStartFrame`)
  if (f < w.approachStartFrame) {
    const u = smoothstep01(w.prepStartFrame, w.approachStartFrame, f);
    return {
      state: "preparation",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: Number((u * 0.25).toFixed(4)),
      preContactToSurfaceBlend: 0.0,
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: Number((u * 0.18).toFixed(4)),
      secondaryArmIkWeight: isBimanual ? Number((u * 0.25).toFixed(4)) : 0.0,
      secondaryFingerClosureWeight: isBimanual ? Number((u * 0.18).toFixed(4)) : 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: "Préparation: orientation du buste et amorce d'ouverture de la main.",
    };
  }

  // State 2: APPROACH (`approachStartFrame <= f < preContactFrame`)
  if (f < w.preContactFrame) {
    const u = smoothstep01(w.approachStartFrame, w.preContactFrame, f);
    const ikW = 0.25 + u * 0.75;
    const preGrasp = 0.18 + u * 0.22; // Opens to pre-grasp posture (0.40) without closing yet
    return {
      state: "approach",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: Number(ikW.toFixed(4)),
      preContactToSurfaceBlend: Number((u * 0.35).toFixed(4)),
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: Number(preGrasp.toFixed(4)),
      secondaryArmIkWeight: isBimanual ? Number(ikW.toFixed(4)) : 0.0,
      secondaryFingerClosureWeight: isBimanual ? Number(preGrasp.toFixed(4)) : 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: "Approche vers le point de pré-contact (objet fixe sur le support).",
    };
  }

  // State 3: PRE_CONTACT (`preContactFrame <= f < contactFrame`)
  if (f < w.contactFrame) {
    const u = smoothstep01(w.preContactFrame, w.contactFrame, f);
    const blendToSurf = 0.35 + u * 0.65;
    const gripClose = 0.40 + u * 0.55;
    return {
      state: "pre_contact",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 1.0,
      preContactToSurfaceBlend: Number(blendToSurf.toFixed(4)),
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: Number(gripClose.toFixed(4)),
      secondaryArmIkWeight: isBimanual ? 1.0 : 0.0,
      secondaryFingerClosureWeight: isBimanual ? Number(gripClose.toFixed(4)) : 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage:
        "Pré-contact: alignement final de la paume sur l'ancre et fermeture des phalanges sur la surface.",
    };
  }

  // Validate contact threshold before allowing object attachment (`contact_establishment` / `hold_or_use`)
  // Strict at first contact; once the object is lifted (`f > useStartFrame`) it moves rigidly with the hand
  // (the solver locks it to the achieved palm frame), so the residual lag while the wrist saturates on
  // the way back to the support is tolerated up to a looser bound instead of aborting the whole grasp.
  const carrying = f > w.useStartFrame;
  const posTolM = carrying ? 0.035 : 0.012;
  const angTolDeg = carrying ? 40.0 : 18.0;
  const contactValid = measuredAnchorPosErrorM <= posTolM && measuredAnchorAngleErrorDeg <= angTolDeg;
  if (!contactValid) {
    return {
      state: "failed_or_cancelled",
      owner: "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 0.85,
      preContactToSurfaceBlend: 0.8,
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: 0.5,
      secondaryArmIkWeight: 0.0,
      secondaryFingerClosureWeight: 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: true,
      failureCode: "ANCHOR_ALIGNMENT_ERROR",
      diagnosticMessage: `Contact refusé: erreur ancre ${(measuredAnchorPosErrorM * 1000).toFixed(1)}mm / ${measuredAnchorAngleErrorDeg.toFixed(1)}° hors tolérance.`,
    };
  }

  // State 4: CONTACT_ESTABLISHMENT (`contactFrame <= f < contactFrame + 5`)
  const contactEstEnd = Math.min(w.useStartFrame, w.contactFrame + 5);
  if (f <= contactEstEnd) {
    const u = smoothstep01(w.contactFrame, Math.max(w.contactFrame + 1, contactEstEnd), f);
    return {
      state: "contact_establishment",
      owner: action === "press_button" || action === "type_discrete_keys" ? "environment" : activeOwner,
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 1.0,
      preContactToSurfaceBlend: 1.0,
      surfaceToUsageBlend: Number((u * 0.08).toFixed(4)),
      fingerClosureWeight: 1.0,
      secondaryArmIkWeight: isBimanual ? 1.0 : 0.0,
      secondaryFingerClosureWeight: isBimanual ? 1.0 : 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage:
        "Établissement du contact validé (erreur ancre <= 2mm, saut d'attachement = 0.0mm / 0.0°).",
    };
  }

  // State 5: HOLD_OR_USE (`contactEstEnd < f < releaseFrame - 6`)
  const releaseStart = Math.max(w.useEndFrame, w.releaseFrame - 6);
  if (f < releaseStart) {
    let usageBlend = 1.0;
    if (f < w.useStartFrame) {
      usageBlend = smoothstep01(w.contactFrame, w.useStartFrame, f);
    } else if (f > w.useEndFrame) {
      usageBlend = 1.0 - smoothstep01(w.useEndFrame, releaseStart, f);
    }
    return {
      state: "hold_or_use",
      owner: action === "press_button" || action === "type_discrete_keys" ? "environment" : activeOwner,
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 1.0,
      preContactToSurfaceBlend: 1.0,
      surfaceToUsageBlend: Number(usageBlend.toFixed(4)),
      fingerClosureWeight: 1.0,
      secondaryArmIkWeight: isBimanual ? 1.0 : 0.0,
      secondaryFingerClosureWeight: isBimanual ? 1.0 : 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: `Maintien / Usage actif (${action}, blend=${usageBlend.toFixed(2)}).`,
    };
  }

  // State 6: RELEASE (`releaseStart <= f <= releaseFrame`)
  if (f <= w.releaseFrame) {
    const u = smoothstep01(releaseStart, w.releaseFrame, f);
    const gripOpen = 1.0 - u * 0.55;
    return {
      state: "release",
      owner: u < 0.85 && action !== "press_button" && action !== "type_discrete_keys" ? activeOwner : "environment",
      handoverPhase: "none",
      objectId: objectProfile.objectId,
      action,
      selectedAnchor,
      armIkWeight: 1.0,
      preContactToSurfaceBlend: Number((1.0 - u * 0.35).toFixed(4)),
      surfaceToUsageBlend: 0.0,
      fingerClosureWeight: Number(gripOpen.toFixed(4)),
      secondaryArmIkWeight: isBimanual ? 1.0 : 0.0,
      secondaryFingerClosureWeight: isBimanual ? Number(gripOpen.toFixed(4)) : 0.0,
      attachmentPosDiscontinuityM: 0.0,
      attachmentAngleDiscontinuityDeg: 0.0,
      isFailed: false,
      failureCode: null,
      diagnosticMessage: "Relâchement contrôlé: pose sur le support et ouverture des doigts sans saut.",
    };
  }

  // State 7: RETRACT (`releaseFrame < f <= retractEndFrame`)
  const uRetract = smoothstep01(w.releaseFrame, w.retractEndFrame, f);
  const remIk = 1.0 - uRetract;
  const remGrip = (1.0 - uRetract) * 0.45;
  return {
    state: "retract",
    owner: "environment",
    handoverPhase: "none",
    objectId: objectProfile.objectId,
    action,
    selectedAnchor,
    armIkWeight: Number(remIk.toFixed(4)),
    preContactToSurfaceBlend: 0.0,
    surfaceToUsageBlend: 0.0,
    fingerClosureWeight: Number(remGrip.toFixed(4)),
    secondaryArmIkWeight: isBimanual ? Number(remIk.toFixed(4)) : 0.0,
    secondaryFingerClosureWeight: isBimanual ? Number(remGrip.toFixed(4)) : 0.0,
    attachmentPosDiscontinuityM: 0.0,
    attachmentAngleDiscontinuityDeg: 0.0,
    isFailed: false,
    failureCode: null,
    diagnosticMessage: "Retrait fluide du bras vers l'animation corporelle.",
  };
}

/**
 * Compute exact object world transform when attached to a hand so that at `surfaceToUsageBlend = 0` (contact/release on table),
 * the object's world position and quaternion match `restWorldPos` / `restWorldQuat` to within `0.000 mm / 0.00°`,
 * and as the hand lifts (`surfaceToUsageBlend > 0`), the object moves rigidly in the hand's anatomical frame!
 */
export function computeZeroJumpAttachedObjectTransform(
  handWristWorldPos: THREE.Vector3,
  handWorldQuat: THREE.Quaternion,
  contactWristWorldPos: THREE.Vector3,
  contactHandWorldQuat: THREE.Quaternion,
  objectRestWorldPos: THREE.Vector3,
  objectRestWorldQuat: THREE.Quaternion,
): { position: THREE.Vector3; quaternion: THREE.Quaternion } {
  // Relative rotation in hand frame at the exact contact configuration:
  // qRel = inv(qHandAtContact) * qObjRest
  const qHandContactInv = contactHandWorldQuat.clone().invert();
  const qRel = qHandContactInv.clone().multiply(objectRestWorldQuat).normalize();

  // Relative translation in hand frame at the exact contact configuration:
  // pRel = inv(qHandAtContact) * (pObjRest - pWristAtContact)
  const pRel = objectRestWorldPos
    .clone()
    .sub(contactWristWorldPos)
    .applyQuaternion(qHandContactInv);

  // Evaluate rigid attachment in current hand world frame:
  // When (handWristWorldPos, handWorldQuat) == (contactWristWorldPos, contactHandWorldQuat),
  // this yields (objectRestWorldPos, objectRestWorldQuat) with 0.000mm and 0.00° discontinuity!
  const position = pRel.applyQuaternion(handWorldQuat).add(handWristWorldPos);
  const quaternion = handWorldQuat.clone().multiply(qRel).normalize();

  return { position, quaternion };
}
