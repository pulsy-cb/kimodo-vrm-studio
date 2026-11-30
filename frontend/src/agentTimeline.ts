/**
 * Read-only phase timeline & agent tool-call drawer for `viewer.html?scenario=<id>`.
 */

export interface AgentPhaseSummary {
  index: number;
  name: string;
  status: string;
  selected_version: number | null;
  approved_reason?: string | null;
  spec?: { duration_sec?: number; start_time_sec?: number };
}

export async function mountAgentScenarioTimeline(
  scenarioId: string,
  onSeekFrame: (frame: number) => void,
  onLoadMotionUrl: (url: string, label: string) => Promise<void>,
): Promise<void> {
  const res = await fetch(`/api/v1/agent/scenario/${encodeURIComponent(scenarioId)}`);
  if (!res.ok) return;
  const data = (await res.json()) as {
    scenario_id: string;
    status: string;
    final_motion_url?: string | null;
    phases: AgentPhaseSummary[];
  };

  if (data.final_motion_url) {
    await onLoadMotionUrl(data.final_motion_url, `${scenarioId} (${data.status})`);
  }

  const bar = document.createElement("div");
  bar.id = "agent-phase-bar";
  bar.style.cssText =
    "position:fixed;bottom:76px;left:50%;transform:translateX(-50%);display:flex;gap:6px;z-index:20;" +
    "background:rgba(15,23,42,0.85);padding:6px 10px;border-radius:999px;border:1px solid rgba(148,163,184,0.25);";

  const colors: Record<string, string> = {
    approved: "#22c55e",
    best_effort: "#f59e0b",
    reviewing: "#38bdf8",
    failed: "#ef4444",
    pending: "#64748b",
  };

  for (const ph of data.phases || []) {
    const btn = document.createElement("button");
    const startSec = ph.spec?.start_time_sec ?? 0;
    btn.textContent = `${ph.index + 1}. ${ph.name}`;
    btn.title = `${ph.status}${ph.approved_reason ? ` — ${ph.approved_reason}` : ""}`;
    btn.style.cssText =
      `border:none;border-radius:999px;padding:4px 10px;font-size:12px;cursor:pointer;color:#0f172a;font-weight:600;` +
      `background:${colors[ph.status] || "#94a3b8"};`;
    btn.addEventListener("click", () => onSeekFrame(Math.round(startSec * 30)));
    bar.appendChild(btn);
  }
  document.body.appendChild(bar);
}
