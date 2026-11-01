/**
 * Director QA: deterministic checks that a camera shot actually frames what it is supposed to frame.
 *
 * Built to catch the recurring failures of generated videos (camera pointing the wrong way, subject cropped or too
 * tiny, subject seen from behind, a wall/prop between camera and subject, camera inside geometry or below the floor,
 * look-at target nowhere near the declared subjects). Pure geometry on a live THREE scene, so it works for any
 * project/decor; the numbers are meant to be paired with a vision pass (contact sheet + `ShotQaReport`) by a
 * multimodal model for what geometry cannot judge (is it the right character, does it look good).
 */
import * as THREE from "three";

export interface QaSubject {
  id: string;
  kind: "character" | "prop";
  /** Key world points: characters give head/torso/feet, props give center. */
  points: { head?: THREE.Vector3; torso?: THREE.Vector3; feet?: THREE.Vector3; center?: THREE.Vector3 };
  /** Direction the subject faces (world, unit). Characters only. */
  forward?: THREE.Vector3;
  /** Object whose meshes must not count as occluders for this subject. */
  root?: THREE.Object3D;
  /** World bounds (props): on-screen size is measured from its 8 projected corners, not from key points. */
  bounds?: THREE.Box3;
  /** The shot is *about* this subject (first listed subject by default). */
  primary?: boolean;
}

export interface QaOptions {
  /** Minimum on-screen body height (fraction of frame height) for a character that is not a tight close-up. */
  minCharacterHeightFrac?: number;
  minPropHeightFrac?: number;
  /** Everything that can block the view: meshes of visible sets/props/actors. */
  occluderRoots?: THREE.Object3D[];
  /** Camera must stay inside this world box (decor bounds). */
  worldBounds?: { min: THREE.Vector3; max: THREE.Vector3 };
  /** Expected viewing side for characters: warn if the camera sees their back (dot(forward, toCamera) below this). */
  minFacingDot?: number;
}

export type QaSeverity = "error" | "warning";
export interface QaIssue {
  code: string;
  severity: QaSeverity;
  subject?: string;
  message: string;
}

export interface QaSubjectMetrics {
  id: string;
  kind: string;
  distanceM: number;
  inFrame: { head?: boolean; torso?: boolean; feet?: boolean; center?: boolean };
  heightFrac: number;
  facingDot: number | null;
  occludedBy: string | null;
  offAxisDeg: number;
}

export interface ShotQaReport {
  ok: boolean;
  camera: { position: number[]; target: number[]; fovDeg: number; aspect: number; rollDeg: number };
  subjects: QaSubjectMetrics[];
  issues: QaIssue[];
}

const _v = new THREE.Vector3();

function toNdc(p: THREE.Vector3, camera: THREE.PerspectiveCamera): { x: number; y: number; behind: boolean } {
  const view = _v.copy(p).applyMatrix4(camera.matrixWorldInverse);
  const behind = view.z >= 0; // camera looks down -Z in view space
  const ndc = p.clone().project(camera);
  return { x: ndc.x, y: ndc.y, behind };
}

function visibleInHierarchy(o: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n; n = n.parent) if (!n.visible) return false;
  return true;
}

function isInside(root: THREE.Object3D | undefined, o: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n; n = n.parent) if (n === root) return true;
  return false;
}

/** First visible mesh between `from` and `to` that does not belong to the subject itself. */
function firstOccluder(
  from: THREE.Vector3,
  to: THREE.Vector3,
  roots: THREE.Object3D[],
  ignoreRoot?: THREE.Object3D,
  alsoIgnore: THREE.Object3D[] = [],
): string | null {
  const dir = to.clone().sub(from);
  const dist = dir.length();
  if (dist < 0.05) return null;
  dir.normalize();
  const ray = new THREE.Raycaster(from, dir, 0.05, dist - 0.08);
  const meshes: THREE.Object3D[] = [];
  for (const r of roots) {
    r.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && visibleInHierarchy(o) && !isInside(ignoreRoot, o) && !alsoIgnore.some((r) => isInside(r, o))) meshes.push(o);
    });
  }
  const hits = ray.intersectObjects(meshes, false);
  for (const h of hits) {
    const m = h.object as THREE.Mesh;
    const mat = Array.isArray(m.material) ? m.material[0] : m.material;
    // Ignore transparent glass-like surfaces: they are see-through on purpose.
    if ((mat as THREE.Material)?.transparent && (mat as THREE.Material).opacity < 0.7) continue;
    return h.object.name || h.object.parent?.name || "mesh";
  }
  return null;
}

/**
 * Analyse the CURRENT state of the scene from `camera` (call after posing the actors and placing the camera,
 * `camera.updateMatrixWorld(true)` is done here).
 */
export function analyzeShot(
  camera: THREE.PerspectiveCamera,
  subjects: QaSubject[],
  options: QaOptions = {},
): ShotQaReport {
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const minChar = options.minCharacterHeightFrac ?? 0.1;
  const minProp = options.minPropHeightFrac ?? 0.08;
  const minFacing = options.minFacingDot ?? -0.25;
  const roots = options.occluderRoots ?? [];

  const issues: QaIssue[] = [];
  const metrics: QaSubjectMetrics[] = [];
  const camPos = camera.getWorldPosition(new THREE.Vector3());
  const camFwd = camera.getWorldDirection(new THREE.Vector3());
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
  const rollDeg = THREE.MathUtils.radToDeg(Math.atan2(up.clone().cross(new THREE.Vector3(0, 1, 0)).dot(camFwd), up.y));

  const insideBounds = (p: THREE.Vector3) =>
    !options.worldBounds ||
    (p.x >= options.worldBounds.min.x && p.x <= options.worldBounds.max.x &&
      p.y >= options.worldBounds.min.y && p.y <= options.worldBounds.max.y &&
      p.z >= options.worldBounds.min.z && p.z <= options.worldBounds.max.z);
  if (!insideBounds(camPos)) {
    issues.push({ code: "CAMERA_OUT_OF_BOUNDS", severity: "error", message: "camera is outside the decor bounds (behind a wall or off the set)" });
  }
  if (camPos.y < 0.15) issues.push({ code: "CAMERA_BELOW_FLOOR", severity: "error", message: `camera at y=${camPos.y.toFixed(2)}m is at/below the floor` });
  if (Math.abs(rollDeg) > 12) issues.push({ code: "CAMERA_ROLL", severity: "warning", message: `camera roll ${rollDeg.toFixed(1)} deg is large` });
  if (roots.length) {
    // Camera buried in a solid: a ray from the camera in 4 horizontal directions hits a back-face at ~0 distance.
    const hit = firstOccluder(camPos, camPos.clone().add(camFwd.clone().multiplyScalar(0.16)), roots);
    if (hit) issues.push({ code: "CAMERA_IN_GEOMETRY", severity: "error", message: `camera is touching/inside "${hit}"` });
  }

  const vFov = THREE.MathUtils.degToRad(camera.fov);
  subjects.forEach((s, idx) => {
    const primary = s.primary ?? idx === 0;
    const pts: Array<[keyof QaSubject["points"], THREE.Vector3]> = [];
    for (const k of ["head", "torso", "feet", "center"] as const) {
      const p = s.points[k];
      if (p) pts.push([k, p]);
    }
    const anchor = s.points.torso ?? s.points.center ?? s.points.head ?? new THREE.Vector3();
    const dist = camPos.distanceTo(anchor);
    const inFrame: QaSubjectMetrics["inFrame"] = {};
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [k, p] of pts) {
      const n = toNdc(p, camera);
      inFrame[k] = !n.behind && Math.abs(n.x) <= 1 && Math.abs(n.y) <= 1;
      if (!n.behind) {
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      }
    }
    let heightFrac = Number.isFinite(minY) && maxY > minY ? Number(((maxY - minY) / 2).toFixed(3)) : 0;
    if (s.bounds) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const cx of [s.bounds.min.x, s.bounds.max.x]) for (const cy of [s.bounds.min.y, s.bounds.max.y]) for (const cz of [s.bounds.min.z, s.bounds.max.z]) {
        const n = toNdc(new THREE.Vector3(cx, cy, cz), camera);
        if (n.behind) continue;
        x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y);
      }
      if (x1 > x0) heightFrac = Number(Math.max((y1 - y0) / 2, ((x1 - x0) / 2) * camera.aspect).toFixed(3));
    }
    const toSubject = anchor.clone().sub(camPos).normalize();
    const offAxisDeg = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(toSubject.dot(camFwd), -1, 1)));
    const facingDot = s.forward ? Number(s.forward.clone().normalize().dot(camPos.clone().sub(anchor).normalize()).toFixed(2)) : null;

    // occlusion: look at the most informative point (head for characters, center for props)
    const probe = s.points.head ?? s.points.center ?? anchor;
    // Other declared subjects in front are legitimate foreground (over-the-shoulder), only set geometry / extras block.
    // A character may be partly behind another declared character (over-the-shoulder); a PROP must be clear of everyone.
    const foreground = s.kind === "character" ? subjects.filter((o) => o !== s && o.kind === "character" && o.root).map((o) => o.root as THREE.Object3D) : [];
    const occludedBy = roots.length ? firstOccluder(camPos, probe, roots, s.root, foreground) : null;

    metrics.push({ id: s.id, kind: s.kind, distanceM: Number(dist.toFixed(2)), inFrame, heightFrac, facingDot, occludedBy, offAxisDeg: Number(offAxisDeg.toFixed(1)) });

    const sev: QaSeverity = primary ? "error" : "warning";
    const anyIn = Object.values(inFrame).some(Boolean);
    if (!anyIn) {
      issues.push({ code: "SUBJECT_NOT_IN_FRAME", severity: sev, subject: s.id, message: `${s.id} is not in frame (${offAxisDeg.toFixed(0)} deg off the camera axis, half-FOV ${(THREE.MathUtils.radToDeg(vFov) / 2).toFixed(0)} deg): camera points the wrong way` });
      return;
    }
    if (s.kind === "character") {
      if (inFrame.head === false) issues.push({ code: "HEAD_CROPPED", severity: sev, subject: s.id, message: `${s.id}'s head is out of frame` });
      if (heightFrac > 0 && heightFrac < minChar && inFrame.head && inFrame.feet) {
        issues.push({ code: "SUBJECT_TOO_SMALL", severity: "warning", subject: s.id, message: `${s.id} fills only ${(heightFrac * 100).toFixed(0)}% of the frame height` });
      }
      if (facingDot !== null && facingDot < minFacing && primary) {
        issues.push({ code: "SEEN_FROM_BEHIND", severity: "warning", subject: s.id, message: `${s.id} is seen from behind (facing dot ${facingDot})` });
      }
    } else if (heightFrac > 1.25) {
      issues.push({ code: "PROP_TOO_LARGE", severity: sev, subject: s.id, message: `${s.id} fills ${(heightFrac * 100).toFixed(0)}% of the frame height: camera too close, nothing legible` });
    } else if (heightFrac > 0 && heightFrac < minProp && !(inFrame.center === false)) {
      issues.push({ code: "PROP_TOO_SMALL", severity: sev, subject: s.id, message: `${s.id} is only ${(heightFrac * 100).toFixed(1)}% of the frame height` });
    }
    if (occludedBy) issues.push({ code: "SUBJECT_OCCLUDED", severity: sev, subject: s.id, message: `${s.id} is hidden behind "${occludedBy}"` });
  });

  const primary = metrics[0];
  if (primary && primary.offAxisDeg > 0.45 * THREE.MathUtils.radToDeg(vFov) && Object.values(primary.inFrame).some(Boolean)) {
    issues.push({ code: "SUBJECT_AT_EDGE", severity: "warning", subject: primary.id, message: `${primary.id} sits near the edge of the frame (${primary.offAxisDeg.toFixed(0)} deg off axis)` });
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    camera: {
      position: camPos.toArray().map((n) => Number(n.toFixed(3))),
      target: camPos.clone().add(camFwd).toArray().map((n) => Number(n.toFixed(3))),
      fovDeg: camera.fov,
      aspect: Number(camera.aspect.toFixed(3)),
      rollDeg: Number(rollDeg.toFixed(1)),
    },
    subjects: metrics,
    issues,
  };
}

/** Summarise a list of per-cut reports (for CI-style output and for the vision prompt). */
export function summarizeQa(reports: Array<{ cutId: string; frame: number; report: ShotQaReport }>): {
  cuts: number;
  failing: string[];
  warnings: number;
  errors: number;
} {
  const failing = new Set<string>();
  let warnings = 0;
  let errors = 0;
  for (const r of reports) {
    for (const i of r.report.issues) {
      if (i.severity === "error") {
        errors++;
        failing.add(r.cutId);
      } else warnings++;
    }
  }
  return { cuts: new Set(reports.map((r) => r.cutId)).size, failing: [...failing], warnings, errors };
}
