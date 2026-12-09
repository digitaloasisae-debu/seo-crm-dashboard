import { NextResponse, type NextRequest } from "next/server";
import { checkN8nAuth } from "@/lib/n8n";
import { isCreditError, raiseGeminiAlert } from "@/lib/service-alerts";
import { logActivity } from "@/lib/activity";

/**
 * POST /api/n8n/alert  (called by the "Rankflow - Error alert" n8n workflow when any workflow fails)
 * Body: { workflow, node, message, execution_url }
 * A Gemini "no credit" error raises the dashboard banner; every failure is written to the activity log.
 */
export async function POST(req: NextRequest) {
  const denied = checkN8nAuth(req);
  if (denied) return denied;
  const b = (await req.json().catch(() => ({}))) as { workflow?: string; node?: string; message?: string; execution_url?: string };
  const message = String(b.message ?? "").slice(0, 1000);
  const workflow = String(b.workflow ?? "n8n").slice(0, 120);
  const credit = isCreditError(0, message) || /prepayment|credits/i.test(message);
  if (credit) await raiseGeminiAlert(`n8n: ${workflow}${b.node ? ` (${String(b.node).slice(0, 80)})` : ""}`, message);
  await logActivity({ actorTag: "n8n", action: "n8n.workflow_failed", entity: "workflow", entityId: workflow, after: { node: b.node ?? null, message, execution_url: b.execution_url ?? null, gemini_credit: credit } });
  return NextResponse.json({ ok: true, gemini_credit: credit });
}
