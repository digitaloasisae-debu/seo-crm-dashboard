/**
 * Service alerts shown as a banner across the dashboard (Hamza, 2026-12-09: blogs stopped because Gemini credit ran
 * out and he only found it in n8n's executions). Stored in AppSetting so no schema change is needed.
 */
import { db } from "./db";

export const GEMINI_ALERT = "alert:gemini-credit";
export const GEMINI_TOPUP_URL = "https://aistudio.google.com/";

export type ServiceAlert = { since: string; lastAt: string; source: string; message: string };

/** True for "no money left" errors (402 / prepayment / billing), not for short rate limits. */
export function isCreditError(status: number, msg: string) {
  return status === 402 || /prepayment|credits? (are |is )?(depleted|exhausted)|no credit|billing (is )?(not enabled|disabled|required)/i.test(msg);
}

let maybeOpen = true; // avoids a database write on every successful AI call

export async function raiseGeminiAlert(source: string, message: string) {
  maybeOpen = true;
  const now = new Date().toISOString();
  try {
    const old = await db.appSetting.findUnique({ where: { key: GEMINI_ALERT } });
    const prev = old ? (JSON.parse(old.value) as ServiceAlert) : null;
    const value = JSON.stringify({ since: prev?.since ?? now, lastAt: now, source, message: message.slice(0, 300) } satisfies ServiceAlert);
    await db.appSetting.upsert({ where: { key: GEMINI_ALERT }, create: { key: GEMINI_ALERT, value }, update: { value } });
  } catch (e) {
    console.error("alert.save_failed", e);
  }
}

export async function clearGeminiAlert() {
  if (!maybeOpen) return;
  maybeOpen = false;
  await db.appSetting.deleteMany({ where: { key: GEMINI_ALERT } }).catch(() => {});
}

export async function geminiAlert(): Promise<ServiceAlert | null> {
  const row = await db.appSetting.findUnique({ where: { key: GEMINI_ALERT } }).catch(() => null);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as ServiceAlert;
  } catch {
    return null;
  }
}

/** One tiny Gemini call (a few tokens, hourly and on "check again") to see whether the key still has credit. */
export async function checkGeminiCredit(): Promise<"ok" | "no-credit" | "error" | "not-set"> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return "not-set";
  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }], generationConfig: { maxOutputTokens: 5 } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      maybeOpen = true;
      await clearGeminiAlert();
      return "ok";
    }
    const j = await res.json().catch(() => ({}));
    const msg: string = j?.error?.message || `HTTP ${res.status}`;
    if (isCreditError(res.status, msg)) {
      await raiseGeminiAlert("Credit check", msg);
      return "no-credit";
    }
    return "error";
  } catch {
    return "error";
  }
}
