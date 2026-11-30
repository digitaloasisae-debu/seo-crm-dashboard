/**
 * Real moving Reels (Hamza, 2026-11-27: "I don't want static reels with a background and changing text,
 * I want real reels with moving scenes that make sense"). Google makes each scene as a short clip, on the
 * same Gemini API key: Gemini Omni Flash (Interactions API) when the key has it, else Veo.
 * GEMINI_VIDEO_MODEL picks a model by hand.
 */

const BASE = "https://generativelanguage.googleapis.com/v1beta";

/** How many scenes (clips) one Reel has: SOCIAL_REEL_CLIPS, 1-3 (Hamza chose 1, 8 seconds, on 2026-11-27). */
export function reelClips() {
  return Math.max(1, Math.min(3, Math.round(Number(process.env.SOCIAL_REEL_CLIPS) || 1)));
}

/** Seconds per clip: one clip gets 8s, two or three get 6s each (Veo makes 4, 6 or 8 seconds). */
export function clipSeconds(clips = reelClips()) {
  return clips === 1 ? 8 : 6;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let picked: { model: string; at: number } | null = null;

/**
 * The video model to use: GEMINI_VIDEO_MODEL if set, else the best one this key can call, read from
 * Google's model list (Google renames video models often). Prefers Gemini Omni Flash (newest version;
 * Hamza's key has Omni and no Veo, 2026-11-30), then Veo "fast", then newer Veo. Checked once an hour.
 */
async function videoModel(key: string) {
  if (process.env.GEMINI_VIDEO_MODEL) return process.env.GEMINI_VIDEO_MODEL;
  if (picked && Date.now() - picked.at < 3600_000) return picked.model;
  const names: string[] = [];
  let page = "";
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${BASE}/models?pageSize=1000${page ? `&pageToken=${page}` : ""}`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(20_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Video: could not list models: ${j?.error?.message || `HTTP ${r.status}`}`);
    for (const m of j.models ?? []) {
      const name = String(m.name).replace(/^models\//, "");
      if (/^gemini-omni-[\d.]+-flash$/.test(name) || (/veo/i.test(name) && (m.supportedGenerationMethods ?? []).includes("predictLongRunning"))) names.push(name);
    }
    page = j.nextPageToken ?? "";
    if (!page) break;
  }
  if (!names.length) throw new Error("Video: this Gemini key has no video model (Gemini Omni or Veo). Video needs a paid plan in Google AI Studio.");
  const version = (n: string) => Number(n.match(/(?:veo|omni)-(\d+(?:\.\d+)?)/)?.[1] ?? 0);
  const score = (n: string) => (/omni/.test(n) ? 1000 : 0) + (/fast/.test(n) ? 100 : 0) + version(n) * 10 + (/preview|exp/.test(n) ? 0 : 1);
  const model = names.sort((a, b) => score(b) - score(a))[0];
  picked = { model, at: Date.now() };
  console.log("social.video_model", model, names.join(","));
  return model;
}

const RULES = `Realistic, natural-looking video, as if filmed on a good phone: smooth, slow camera movement, real light, real places and objects. Vertical 9:16.
No people, faces, hands or bodies. No text, letters, captions, subtitles, logos, brand names or watermarks anywhere.`;

/** One clip from Gemini Omni Flash, through the Interactions API, run in the background and polled. */
async function omniClip(key: string, model: string, scene: string, seconds: number): Promise<Buffer> {
  const start = await fetch(`${BASE}/interactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      model,
      input: `${scene.trim()}\n${RULES}\nNo cartoon or 3D-render look, no distorted objects. Quiet natural ambient sound only, no speech, no music.`,
      response_format: { type: "video", delivery: "inline", aspect_ratio: "9:16", duration: `${seconds}s`, resolution: "720p" },
      background: true,
      store: true,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  let it = await start.json().catch(() => ({}));
  if (!start.ok || !it?.id) {
    const msg = it?.error?.message || `HTTP ${start.status}`;
    if (start.status === 429) throw new Error("Video (Gemini Omni) limit reached for now; press Try again later");
    if (/billing|prepayment|credits|paid/i.test(msg)) throw new Error(`Video (Gemini Omni) needs a paid Gemini plan with credit: ${msg}`);
    throw new Error(`Video (Gemini Omni): ${msg}`);
  }
  // Poll until the clip is made (up to about 6 minutes).
  for (let i = 0; i < 72 && !/completed|failed|cancelled|incomplete|budget_exceeded/.test(it.status ?? ""); i++) {
    await sleep(5000);
    const r = await fetch(`${BASE}/interactions/${it.id}`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(120_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Video (Gemini Omni): ${j?.error?.message || `HTTP ${r.status}`}`);
    it = j;
  }
  if (it.status !== "completed") {
    const why = it.errors?.[0]?.message || it.error?.message || it.status;
    if (/in_progress|queued/.test(it.status ?? "")) throw new Error("Video (Gemini Omni) took too long, it will be retried");
    throw new Error(`Video (Gemini Omni) made no clip: ${why}`);
  }
  const video = (it.steps ?? []).flatMap((s: { type?: string; content?: unknown[] }) => (s.type === "model_output" ? s.content ?? [] : [])).reverse().find((c: { type?: string }) => c?.type === "video") as { data?: string; uri?: string } | undefined;
  if (video?.data) return Buffer.from(video.data, "base64");
  if (video?.uri) {
    const u = /^https?:/.test(video.uri) ? video.uri : `${BASE}/${video.uri.replace(/^\/?(v1beta\/)?/, "")}${/:download/.test(video.uri) ? "" : ":download?alt=media"}`;
    const file = await fetch(u, { headers: { "x-goog-api-key": key }, redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!file.ok) throw new Error(`Video (Gemini Omni) download failed: HTTP ${file.status}`);
    return Buffer.from(await file.arrayBuffer());
  }
  console.log("social.omni_no_video", JSON.stringify(it).slice(0, 2000));
  throw new Error(`Video (Gemini Omni) made no clip${it.output_text ? `: ${String(it.output_text).slice(0, 200)}` : ""}`);
}

/** One vertical clip for a scene. Takes 1-3 minutes. */
export async function makeClip(scene: string, seconds = clipSeconds()): Promise<Buffer> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const model = await videoModel(key);
  if (/omni/i.test(model)) return omniClip(key, model, scene, seconds);
  const prompt = `${scene.trim()}\n${RULES}`;
  const start = await fetch(`${BASE}/models/${model}:predictLongRunning`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      instances: [{ prompt }],
      parameters: { aspectRatio: "9:16", durationSeconds: seconds, negativePrompt: "people, person, face, hands, text, letters, subtitles, logo, watermark, cartoon, 3D render, distorted objects" },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const op = await start.json().catch(() => ({}));
  if (!start.ok && seconds !== 8 && /duration/i.test(op?.error?.message ?? "")) return makeClip(scene, 8);
  if (!start.ok || !op?.name) {
    const msg = op?.error?.message || `HTTP ${start.status}`;
    if (start.status === 429) throw new Error("Video (Veo) limit reached for now; press Try again later");
    if (/billing|prepayment|credits|paid/i.test(msg)) throw new Error(`Video (Veo) needs a paid Gemini plan with credit: ${msg}`);
    throw new Error(`Video (Veo): ${msg}`);
  }
  // Poll until the clip is made (up to about 5 minutes).
  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    const r = await fetch(`${BASE}/${op.name}`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(30_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Video (Veo): ${j?.error?.message || `HTTP ${r.status}`}`);
    if (!j.done) continue;
    if (j.error) throw new Error(`Video (Veo): ${j.error.message || "failed"}`);
    const res = j.response?.generateVideoResponse ?? j.response ?? {};
    const filtered = res.raiMediaFilteredReasons?.[0];
    const uri: string | undefined = res.generatedSamples?.[0]?.video?.uri ?? res.generatedVideos?.[0]?.video?.uri;
    if (!uri) throw new Error(`Video (Veo) made no clip${filtered ? `: ${filtered}` : ""}`);
    const file = await fetch(uri, { headers: { "x-goog-api-key": key }, redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!file.ok) throw new Error(`Video (Veo) download failed: HTTP ${file.status}`);
    return Buffer.from(await file.arrayBuffer());
  }
  throw new Error("Video (Veo) took too long, it will be retried");
}
