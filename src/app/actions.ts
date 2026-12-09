"use server";

import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { AccessLevel, Prisma, Role } from "@prisma/client";
import { signIn, signOut } from "@/auth";
import { db } from "@/lib/db";
import { encryptSecret } from "@/lib/crypto";
import { logActivity } from "@/lib/activity";
import { canEdit, requireClientAccess } from "@/lib/access";
import { requireAdmin, requireSuperAdmin, requireUser } from "@/lib/session";
import { runQuality } from "@/lib/quality";
import { learn, learnFromRankings } from "@/lib/brain";
import { REVISE_STALE_MS, autoFixSop, reviseArticle, suggestTitles, type TitleOption } from "@/lib/revise";
import { geminiConfigured } from "@/lib/gemini";
import { checkKeywords } from "@/lib/dataforseo";
import { rescoreContent, runContentScore } from "@/lib/serp";
import { after as afterResponse } from "next/server";
import { addKeywords, processSubmission } from "@/lib/intake";
import { ensureSlots } from "@/lib/posting";
import { pushArticle, testConnection } from "@/lib/wordpress";
import { triggerN8n } from "@/lib/n8n";
import { suggestLinks } from "@/lib/links";
import { toSafeHtml } from "@/lib/content";
import { slugify, splitList, stripTrailingSlash } from "@/lib/utils";

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const ids = (fd: FormData) => fd.getAll("ids").map(String).filter(Boolean);

// ---------- Service alerts ----------

/** "I've topped up, check again" on the Gemini banner: one tiny Gemini call; clears the banner if it works. */
export async function checkGeminiAction() {
  await requireAdmin();
  const { checkGeminiCredit } = await import("@/lib/service-alerts");
  await checkGeminiCredit();
  revalidatePath("/", "layout");
}

// ---------- Auth ----------

export async function loginAction(_prev: string | null, fd: FormData): Promise<string | null> {
  try {
    await signIn("credentials", { email: str(fd, "email").toLowerCase(), password: str(fd, "password"), redirectTo: "/" });
    return null;
  } catch (e) {
    // signIn throws a redirect on success; let it through.
    if ((e as { digest?: string })?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    return "Wrong email or password";
  }
}

export async function logoutAction() {
  await signOut({ redirectTo: "/login" });
}

// ---------- Clients ----------

function clientFields(fd: FormData) {
  return {
    name: str(fd, "name"),
    siteUrl: stripTrailingSlash(str(fd, "siteUrl")),
    businessType: str(fd, "businessType") || null,
    targetCountry: str(fd, "targetCountry") || null,
    primaryCity: str(fd, "primaryCity") || null,
    serviceAreaCities: splitList(str(fd, "serviceAreaCities")),
    servicesOffered: splitList(str(fd, "servicesOffered")),
    targetAudience: str(fd, "targetAudience") || null,
    competitors: splitList(str(fd, "competitors")),
    brandVoiceAvoid: str(fd, "brandVoiceAvoid") || null,
    ctaText: str(fd, "ctaText") || null,
    ctaLink: str(fd, "ctaLink") || null,
    postsPerMonth: Number(str(fd, "postsPerMonth")) || 0,
    preferredDates: splitList(str(fd, "preferredDates")).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)),
    imageRequired: fd.get("imageRequired") === "on",
    imageStyle: str(fd, "imageStyle") || null,
    cmsPlatform: str(fd, "cmsPlatform") || null,
    linkPool: splitList(str(fd, "linkPool")),
    socialLinks: splitList(str(fd, "socialLinks")),
    masterTemplateUrl: str(fd, "masterTemplateUrl") || null,
    gscAccount: str(fd, "gscAccount") || null,
    brandPrimaryColor: str(fd, "brandPrimaryColor") || null,
    brandSecondaryColor: str(fd, "brandSecondaryColor") || null,
    brandAccentColor: str(fd, "brandAccentColor") || null,
    logoUrl: str(fd, "logoUrl") || null,
    autoApproveKeywords: fd.get("autoApproveKeywords") === "on",
  };
}

export async function createClientAction(fd: FormData) {
  // Admins can add clients too (Hamza, 2026-11-17); the Tally onboarding form stays as the other way in.
  const user = await requireAdmin();
  const data = clientFields(fd);
  if (!data.name || !data.siteUrl) throw new Error("Name and website URL are required");
  let slug = slugify(data.name) || "client";
  for (let i = 2; await db.client.findUnique({ where: { slug } }); i++) slug = `${slugify(data.name)}-${i}`;
  const client = await db.client.create({ data: { ...data, slug } });
  // An admin only sees clients they are assigned to, so they own the client they add.
  if (user.role === "ADMIN") await db.clientAssignment.create({ data: { clientId: client.id, userId: user.id, access: "OWNER" } });
  await logActivity({ actorId: user.id, clientId: client.id, action: "client.create", entity: "client", entityId: client.id });
  await ensureSlots(client.id);
  redirect(`/clients/${client.id}/settings`);
}

export async function updateClientAction(clientId: string, fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  const before = await db.client.findUniqueOrThrow({ where: { id: clientId } });
  const data = clientFields(fd);
  const status = str(fd, "status");
  const setStatus = user.role !== "MEMBER" && ["ACTIVE", "PAUSED", "ARCHIVED"].includes(status) && status !== before.status;
  const after = await db.client.update({
    where: { id: clientId },
    data: {
      ...data,
      ...(setStatus ? { status: status as "ACTIVE", ...(status === "ARCHIVED" ? { archivedAt: new Date() } : { archivedAt: null, archiveReason: null }) } : {}),
    },
  });
  await logActivity({ actorId: user.id, clientId, action: "client.update", entity: "client", entityId: clientId, before, after });
  await ensureSlots(clientId);
  revalidatePath(`/clients/${clientId}`, "layout");
}

/** Offboard: Admins and the Super Admin. Keeps every article, ranking, audit and log; stops lists and automation. */
export async function archiveClientAction(clientId: string, fd: FormData) {
  const user = await requireAdmin();
  const before = await db.client.findUniqueOrThrow({ where: { id: clientId } });
  const after = await db.client.update({ where: { id: clientId }, data: { status: "ARCHIVED", archivedAt: new Date(), archiveReason: str(fd, "reason").slice(0, 500) || null } });
  await logActivity({ actorId: user.id, clientId, action: "client.archive", entity: "client", entityId: clientId, before: { status: before.status }, after: { status: after.status, reason: after.archiveReason } });
  revalidatePath("/", "layout");
  redirect("/clients?archived=1");
}

export async function restoreClientAction(clientId: string) {
  const user = await requireAdmin();
  await db.client.update({ where: { id: clientId }, data: { status: "ACTIVE", archivedAt: null, archiveReason: null } });
  await logActivity({ actorId: user.id, clientId, action: "client.restore", entity: "client", entityId: clientId, after: { status: "ACTIVE" } });
  revalidatePath("/", "layout");
}

export async function saveWordpressCredentialAction(clientId: string, fd: FormData) {
  // Super Admin, or an Admin who can edit this client (they add clients now, WordPress login included).
  const user = await requireAdmin();
  await requireClientAccess(user, clientId, "edit");
  const endpoint = stripTrailingSlash(str(fd, "endpoint"));
  const username = str(fd, "username");
  const password = str(fd, "password");
  if (!endpoint || !username) throw new Error("Endpoint and username are required");
  const existing = await db.clientCredential.findUnique({ where: { clientId_kind: { clientId, kind: "WORDPRESS" } } });
  if (!password && !existing) throw new Error("Application password is required");

  const sealed = password ? encryptSecret(password) : {};
  await db.clientCredential.upsert({
    where: { clientId_kind: { clientId, kind: "WORDPRESS" } },
    create: { clientId, kind: "WORDPRESS", endpoint, username, ...(sealed as ReturnType<typeof encryptSecret>) },
    update: { endpoint, username, ...sealed, lastVerifiedAt: null, lastError: null },
  });
  // The password itself is never logged.
  await logActivity({ actorId: user.id, clientId, action: "credential.save", entity: "client", entityId: clientId, after: { endpoint, username, passwordChanged: !!password } });
  revalidatePath(`/clients/${clientId}/settings`);
}

export async function testWordpressAction(clientId: string) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  await testConnection(clientId);
  revalidatePath(`/clients/${clientId}/settings`);
}

export async function setAssignmentAction(clientId: string, fd: FormData) {
  const admin = await requireAdmin();
  const userIds = fd.getAll("userId").map(String).filter(Boolean);
  const access = str(fd, "access") as AccessLevel | "REMOVE";
  const expires = str(fd, "expiresAt");
  if (!userIds.length) throw new Error("Pick at least one team member");
  for (const userId of userIds) {
    if (access === "REMOVE") {
      await db.clientAssignment.deleteMany({ where: { clientId, userId } });
    } else {
      const data = { access, grantedById: admin.id, expiresAt: expires ? new Date(`${expires}T23:59:59Z`) : null };
      await db.clientAssignment.upsert({
        where: { clientId_userId: { clientId, userId } },
        create: { clientId, userId, ...data },
        update: data,
      });
    }
    await logActivity({ actorId: admin.id, clientId, action: "assignment.set", entity: "client", entityId: clientId, after: { userId, access, expires } });
  }
  revalidatePath(`/clients/${clientId}`, "layout");
}

/** Team page: give one member several clients at once. */
export async function assignClientsAction(fd: FormData) {
  const admin = await requireAdmin();
  const userId = str(fd, "userId");
  const clientIds = fd.getAll("clientId").map(String).filter(Boolean);
  const access = str(fd, "access") as AccessLevel | "REMOVE";
  if (!userId) throw new Error("Pick a team member");
  if (!clientIds.length) throw new Error("Tick at least one client");
  const member = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true } });
  if (member.role === "SUPER_ADMIN") throw new Error("The Super Admin already sees every client");
  for (const clientId of clientIds) {
    if (access === "REMOVE") await db.clientAssignment.deleteMany({ where: { clientId, userId } });
    else {
      if (access === "OWNER") await db.clientAssignment.updateMany({ where: { clientId, access: "OWNER", userId: { not: userId } }, data: { access: "EDIT" } });
      const data = { access, grantedById: admin.id, expiresAt: null };
      await db.clientAssignment.upsert({ where: { clientId_userId: { clientId, userId } }, create: { clientId, userId, ...data }, update: data });
    }
    await logActivity({ actorId: admin.id, clientId, action: "assignment.set", entity: "client", entityId: clientId, after: { userId, access } });
  }
  revalidatePath("/", "layout");
}

/** Team page: set the one owner of a client. The previous owner keeps Edit access. */
export async function setClientOwnerAction(clientId: string, fd: FormData) {
  const admin = await requireAdmin();
  const userId = str(fd, "ownerId");
  await db.clientAssignment.updateMany({ where: { clientId, access: "OWNER", ...(userId ? { userId: { not: userId } } : {}) }, data: { access: "EDIT" } });
  if (userId) {
    const data = { access: "OWNER" as AccessLevel, grantedById: admin.id, expiresAt: null };
    await db.clientAssignment.upsert({ where: { clientId_userId: { clientId, userId } }, create: { clientId, userId, ...data }, update: data });
  }
  await logActivity({ actorId: admin.id, clientId, action: "assignment.owner", entity: "client", entityId: clientId, after: { userId: userId || null } });
  revalidatePath("/", "layout");
}

export async function removeAssignmentAction(clientId: string, userId: string) {
  const admin = await requireAdmin();
  await db.clientAssignment.deleteMany({ where: { clientId, userId } });
  await logActivity({ actorId: admin.id, clientId, action: "assignment.remove", entity: "client", entityId: clientId, after: { userId } });
  revalidatePath(`/clients/${clientId}`, "layout");
}

// ---------- Keywords ----------

export async function addKeywordsAction(clientId: string, fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  await addKeywords(clientId, splitList(str(fd, "keywords")), {
    source: "MANUAL",
    submittedBy: user.name,
    actorId: user.id,
    category: str(fd, "category") || undefined,
  });
  revalidatePath(`/clients/${clientId}/keywords`);
}

export async function checkKeywordsAction(clientId: string, all: boolean) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  let result: string;
  try {
    const r = await checkKeywords(clientId, { all });
    result = `ok:${r.checked}:${r.location}`;
    await logActivity({ actorId: user.id, clientId, action: "keyword.check", entity: "client", entityId: clientId, after: { count: r.checked } });
  } catch (e) {
    result = `err:${e instanceof Error ? e.message : String(e)}`;
  }
  redirect(`/clients/${clientId}/keywords?check=${encodeURIComponent(result)}`);
}

export async function setKeywordStatusAction(clientId: string, status: "APPROVED" | "REJECTED" | "PENDING", fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  const selected = ids(fd);
  if (!selected.length) return;
  await db.keyword.updateMany({
    where: { id: { in: selected }, clientId },
    data: { status, approvedById: status === "APPROVED" ? user.id : null },
  });
  await logActivity({ actorId: user.id, clientId, action: `keyword.${status.toLowerCase()}`, entity: "keyword", entityId: selected.join(","), after: { count: selected.length } });
  revalidatePath(`/clients/${clientId}/keywords`);
}

export async function deleteKeywordsAction(clientId: string, fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  const selected = ids(fd);
  if (!selected.length) return;
  // Super admin can delete any keyword; others only keywords no topic has used yet. Topics keep their keyword text.
  const where = { id: { in: selected }, clientId, ...(user.role === "SUPER_ADMIN" ? {} : { used: false }) };
  const gone = await db.keyword.findMany({ where, select: { keyword: true } });
  await db.keyword.deleteMany({ where });
  await logActivity({ actorId: user.id, clientId, action: "keyword.delete", entity: "keyword", entityId: selected.join(","), before: { keywords: gone.map((k) => k.keyword) } });
  revalidatePath(`/clients/${clientId}/keywords`);
}

/** Super admin only. A topic that already has an article is removed, but the article stays. */
export async function deleteTopicsAction(clientId: string, fd: FormData) {
  const user = await requireUser();
  if (user.role !== "SUPER_ADMIN") throw new Error("Only the super admin can delete topics");
  const selected = ids(fd);
  if (!selected.length) return;
  const gone = await db.topic.findMany({ where: { id: { in: selected }, clientId }, select: { id: true, title: true } });
  await db.$transaction([
    db.article.updateMany({ where: { topicId: { in: gone.map((t) => t.id) } }, data: { topicId: null } }),
    db.topic.deleteMany({ where: { id: { in: gone.map((t) => t.id) } } }),
  ]);
  await logActivity({ actorId: user.id, clientId, action: "topic.delete", entity: "topic", entityId: selected.join(","), before: { titles: gone.map((t) => t.title) } });
  revalidatePath(`/clients/${clientId}/topics`);
}

// ---------- Topics ----------

export async function setTopicStatusAction(clientId: string, status: "APPROVED" | "REJECTED", fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  const selected = ids(fd);
  if (!selected.length) return;
  await db.topic.updateMany({
    where: { id: { in: selected }, clientId },
    data: { status, approvedById: status === "APPROVED" ? user.id : null, reviewNote: str(fd, "note") || null },
  });
  await logActivity({ actorId: user.id, clientId, action: `topic.${status.toLowerCase()}`, entity: "topic", entityId: selected.join(","), after: { count: selected.length } });
  revalidatePath(`/clients/${clientId}/topics`);
}

export async function editTopicAction(topicId: string, fd: FormData) {
  const user = await requireUser();
  const topic = await db.topic.findUniqueOrThrow({ where: { id: topicId } });
  await requireClientAccess(user, topic.clientId, "edit");
  const after = await db.topic.update({
    where: { id: topicId },
    data: {
      title: str(fd, "title"), angle: str(fd, "angle") || null, category: str(fd, "category") || null, status: "GENERATED",
      ...(fd.has("targetCity") ? { targetCity: str(fd, "targetCity") || null } : {}),
      ...(fd.has("seoTitle") ? { seoTitle: str(fd, "seoTitle") || null, metaDescription: str(fd, "metaDescription") || null } : {}),
      // One H2 per line; "Heading — notes" keeps the notes.
      ...(fd.has("outline") ? { outline: str(fd, "outline").split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => { const [h, ...n] = l.replace(/^\d+[.)]\s*/, "").split(/\s+[—–]\s+/); return { heading: h.trim(), notes: n.join(" — ").trim() }; }) } : {}),
    },
  });
  await logActivity({ actorId: user.id, clientId: topic.clientId, action: "topic.edit", entity: "topic", entityId: topicId, before: topic, after });
  revalidatePath(`/clients/${topic.clientId}/topics`);
}

/** Rewrites one topic's outline with AI, following the team's instruction. */
export async function reshapeOutlineAction(topicId: string, fd: FormData) {
  const user = await requireUser();
  const topic = await db.topic.findUniqueOrThrow({ where: { id: topicId }, select: { clientId: true, outline: true, title: true } });
  await requireClientAccess(user, topic.clientId, "edit");
  const instruction = str(fd, "outlineHint");
  const { reshapeOutline } = await import("@/lib/topic-brief");
  try {
    const after = await reshapeOutline(topicId, instruction);
    await db.topic.update({ where: { id: topicId }, data: { briefError: null } });
    await logActivity({ actorId: user.id, clientId: topic.clientId, action: "topic.outline_ai", entity: "topic", entityId: topicId, before: { outline: topic.outline, title: topic.title }, after: { instruction, outline: after.outline, title: after.title } });
  } catch (e) {
    await db.topic.update({ where: { id: topicId }, data: { briefError: `Outline change failed: ${e instanceof Error ? e.message : String(e)}` } });
  }
  revalidatePath(`/clients/${topic.clientId}/topics`);
}

/** Research and rewrite topic briefs (Google Search + the SERP). Runs in the background, 30–90 seconds each. */
export async function briefTopicsAction(clientId: string, fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  const selected = ids(fd).length ? ids(fd) : [str(fd, "topicId")].filter(Boolean);
  const topics = await db.topic.findMany({ where: { id: { in: selected }, clientId, article: { is: null } }, select: { id: true } });
  if (!topics.length) return;
  await db.topic.updateMany({ where: { id: { in: topics.map((t) => t.id) } }, data: { briefingAt: new Date(), briefError: null } });
  const { briefTopics } = await import("@/lib/topic-brief");
  afterResponse(() => briefTopics(topics.map((t) => t.id)));
  revalidatePath(`/clients/${clientId}/topics`);
}

export async function runN8nAction(clientId: string, which: "WF1" | "WF2") {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  let result: string;
  try {
    await triggerN8n(which, { client_id: clientId, requested_by: user.email });
    await logActivity({ actorId: user.id, clientId, action: `n8n.trigger_${which.toLowerCase()}`, entity: "client", entityId: clientId });
    result = `ok:${which}`;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await logActivity({ actorId: user.id, clientId, action: `n8n.trigger_${which.toLowerCase()}_failed`, entity: "client", entityId: clientId, after: { error } });
    result = `${which} failed: ${error}`;
  }
  revalidatePath(`/clients/${clientId}`, "layout");
  redirect(`/clients/${clientId}?n8n=${encodeURIComponent(result)}`);
}

// ---------- Articles ----------

async function articleForEdit(articleId: string) {
  const user = await requireUser();
  const article = await db.article.findUniqueOrThrow({ where: { id: articleId } });
  await requireClientAccess(user, article.clientId, "edit");
  return { user, article };
}

export async function saveArticleAction(articleId: string, fd: FormData) {
  const { user, article } = await articleForEdit(articleId);
  if (["PUSHING", "PUSHED_DRAFT"].includes(article.status)) throw new Error("This article is already in WordPress; edit it there");
  const after = await db.article.update({
    where: { id: articleId },
    data: {
      metaTitle: str(fd, "metaTitle"),
      slug: slugify(str(fd, "slug") || str(fd, "metaTitle")),
      metaDescription: str(fd, "metaDescription") || null,
      focusKeyword: str(fd, "focusKeyword") || article.focusKeyword,
      featuredImageUrl: str(fd, "featuredImageUrl") || null,
      bodyHtml: toSafeHtml({ html: String(fd.get("bodyHtml") ?? "") }),
    },
  });
  await logActivity({ actorId: user.id, clientId: article.clientId, action: "article.edit", entity: "article", entityId: articleId, before: { metaTitle: article.metaTitle, slug: article.slug }, after: { metaTitle: after.metaTitle, slug: after.slug } });
  await runQuality(articleId).catch(() => null);
  await rescoreContent(articleId).catch(() => null);
  revalidatePath(`/articles/${articleId}`);
}

// ---------- SOP checker, notes and the client brain ----------

export async function runAiReviewAction(articleId: string) {
  const user = await requireUser();
  const article = await db.article.findUniqueOrThrow({ where: { id: articleId }, select: { clientId: true } });
  await requireClientAccess(user, article.clientId, "edit");
  await runQuality(articleId, { ai: true });
  revalidatePath(`/articles/${articleId}`);
}

export async function rewriteArticleAction(articleId: string, _prev: string | null, fd: FormData): Promise<string | null> {
  const { user, article } = await articleForEdit(articleId);
  if (["PUSHING", "PUSHED_DRAFT"].includes(article.status)) return "This article is already in WordPress; edit it there";
  if (!geminiConfigured()) return "Add GEMINI_API_KEY in Vercel first";
  if (article.revisingAt && Date.now() - article.revisingAt.getTime() < REVISE_STALE_MS) return "A rewrite is already running";
  const instructions = str(fd, "instructions").slice(0, 4000);
  const pending = await db.articleNote.count({ where: { articleId, appliedAt: null } });
  if (!instructions && pending === 0) return "Write what you want changed, or add a note first";
  if (instructions) {
    // What they asked for is feedback too: save it as a note so the brain learns from it.
    await db.articleNote.create({ data: { articleId, clientId: article.clientId, authorId: user.id, kind: "CONTENT", body: instructions } });
  }
  await db.article.update({ where: { id: articleId }, data: { revisingAt: new Date(), reviseError: null } });
  afterResponse(async () => {
    await reviseArticle(articleId, { instructions: "", userId: user.id });
    if (instructions) await learn(article.clientId).catch((e) => console.error("brain.learn_failed", article.clientId, e));
  });
  revalidatePath(`/articles/${articleId}`);
  return null;
}

export async function fixSopAction(articleId: string) {
  const { user, article } = await articleForEdit(articleId);
  if (["PUSHING", "PUSHED_DRAFT"].includes(article.status)) throw new Error("This article is already in WordPress; edit it there");
  if (!geminiConfigured()) throw new Error("Add GEMINI_API_KEY in Vercel first");
  if (article.revisingAt && Date.now() - article.revisingAt.getTime() < REVISE_STALE_MS) return;
  await db.article.update({ where: { id: articleId }, data: { revisingAt: new Date(), reviseError: null } });
  afterResponse(() => autoFixSop(articleId, { userId: user.id, minScore: 100 }).then(() => undefined));
  revalidatePath(`/articles/${articleId}`);
}

export async function contentScoreAction(articleId: string, refresh: boolean, _prev: string | null): Promise<string | null> {
  const { article } = await articleForEdit(articleId);
  try {
    await runContentScore(articleId, { refresh });
    // A new focus keyword has no Google research yet (competitor reviews, PAA plan): fetch it in the background.
    const { cachedResearch, getResearch } = await import("@/lib/research");
    const kw = article.focusKeyword;
    const cached = await cachedResearch(article.clientId, kw).catch(() => null);
    // No research yet for this keyword, or research with no competitor pages (older runs couldn't open Google's redirect links).
    if (kw.trim().split(/\s+/).length >= 2 && (!cached || (refresh && cached.competitors.length === 0))) {
      afterResponse(() => getResearch(article.clientId, kw, { refresh: !!cached }).then(() => runQuality(articleId)).then(() => undefined).catch((e) => console.error("research_failed", articleId, e)));
    }
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  revalidatePath(`/articles/${articleId}`);
  return null;
}

export type TitleState = { options?: TitleOption[]; error?: string } | null;

export async function titleOptionsAction(articleId: string, _prev: TitleState, fd: FormData): Promise<TitleState> {
  await articleForEdit(articleId);
  try {
    const options = await suggestTitles(articleId, str(fd, "hint").slice(0, 1000));
    return options.length ? { options } : { error: "The AI didn't return any options. Try again." };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function applyTitleAction(articleId: string, title: string, description: string) {
  const { user, article } = await articleForEdit(articleId);
  if (["PUSHING", "PUSHED_DRAFT"].includes(article.status)) throw new Error("This article is already in WordPress; edit it there");
  await db.article.update({ where: { id: articleId }, data: { metaTitle: title, metaDescription: description || article.metaDescription, slug: slugify(title) } });
  await logActivity({ actorId: user.id, clientId: article.clientId, action: "article.title_option", entity: "article", entityId: articleId, before: { metaTitle: article.metaTitle }, after: { metaTitle: title } });
  await runQuality(articleId).catch(() => null);
  revalidatePath(`/articles/${articleId}`);
}

export async function restoreRevisionAction(revisionId: string) {
  const rev = await db.articleRevision.findUniqueOrThrow({ where: { id: revisionId } });
  const { user, article } = await articleForEdit(rev.articleId);
  if (["PUSHING", "PUSHED_DRAFT"].includes(article.status)) throw new Error("This article is already in WordPress; edit it there");
  await db.$transaction([
    // Keep the current version too, so a restore can be undone.
    db.articleRevision.create({ data: { articleId: article.id, metaTitle: article.metaTitle, metaDescription: article.metaDescription, bodyHtml: article.bodyHtml, request: `Restored the version from ${rev.createdAt.toISOString().slice(0, 16).replace("T", " ")}`, changes: [], createdById: user.id } }),
    db.article.update({ where: { id: article.id }, data: { metaTitle: rev.metaTitle, metaDescription: rev.metaDescription, bodyHtml: rev.bodyHtml } }),
  ]);
  await logActivity({ actorId: user.id, clientId: article.clientId, action: "article.restore", entity: "article", entityId: article.id });
  await runQuality(article.id).catch(() => null);
  revalidatePath(`/articles/${article.id}`);
}

export async function addNoteAction(articleId: string, _prev: string | null, fd: FormData): Promise<string | null> {
  const user = await requireUser();
  const article = await db.article.findUniqueOrThrow({ where: { id: articleId }, select: { clientId: true } });
  await requireClientAccess(user, article.clientId, "view");
  const body = str(fd, "body");
  if (body.length < 3) return "Write a note first";
  const kind = (["GENERAL", "CONTENT", "TITLE", "IMAGE"].includes(str(fd, "kind")) ? str(fd, "kind") : "GENERAL") as "GENERAL" | "CONTENT" | "TITLE" | "IMAGE";
  await db.articleNote.create({ data: { articleId, clientId: article.clientId, authorId: user.id, kind, quote: str(fd, "quote") || null, body } });
  await logActivity({ actorId: user.id, clientId: article.clientId, action: "note.add", entity: "article", entityId: articleId });
  // Teach the client's brain in the background.
  afterResponse(() => learn(article.clientId).catch((e) => console.error("brain.learn_failed", article.clientId, e)));
  revalidatePath(`/articles/${articleId}`);
  return null;
}

export async function deleteNoteAction(noteId: string) {
  const user = await requireUser();
  const note = await db.articleNote.findUniqueOrThrow({ where: { id: noteId } });
  if (note.authorId !== user.id && user.role === "MEMBER") throw new Error("You can only delete your own notes");
  await requireClientAccess(user, note.clientId, "view");
  await db.articleNote.delete({ where: { id: noteId } });
  revalidatePath(`/articles/${note.articleId}`);
}

export async function saveBrainAction(clientId: string, fd: FormData) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  const rules = String(fd.get("rules") ?? "").slice(0, 20000);
  await db.clientBrain.upsert({ where: { clientId }, create: { clientId, rules, version: 1, updatedById: user.id }, update: { rules, version: { increment: 1 }, updatedById: user.id } });
  await logActivity({ actorId: user.id, clientId, action: "brain.edit", entity: "client", entityId: clientId });
  revalidatePath(`/clients/${clientId}/brain`);
}

export async function relearnBrainAction(clientId: string, all: boolean) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  let result = "ok";
  try {
    const r = await learn(clientId, { all });
    result = r.skipped ? "nothing" : `ok:${r.changes.length}`;
  } catch (e) {
    result = `err:${e instanceof Error ? e.message : String(e)}`;
  }
  redirect(`/clients/${clientId}/brain?learn=${encodeURIComponent(result)}`);
}

export async function learnRankingsAction(clientId: string) {
  const user = await requireUser();
  await requireClientAccess(user, clientId, "edit");
  let result: string;
  try {
    const r = await learnFromRankings(clientId);
    result = r.skipped ? `skip:${r.reason}` : `ok:${r.changes.length}`;
  } catch (e) {
    result = `err:${e instanceof Error ? e.message : String(e)}`;
  }
  redirect(`/clients/${clientId}/brain?learn=${encodeURIComponent(result)}`);
}

export async function saveSopAction(fd: FormData) {
  const user = await requireSuperAdmin();
  const value = String(fd.get("sop") ?? "").trim();
  if (value) await db.appSetting.upsert({ where: { key: "sop" }, create: { key: "sop", value }, update: { value } });
  else await db.appSetting.deleteMany({ where: { key: "sop" } });
  await logActivity({ actorId: user.id, action: "sop.edit", entity: "setting", entityId: "sop" });
  revalidatePath("/sop");
}

export async function reviewArticleAction(articleId: string, decision: "APPROVED" | "CHANGES_REQUESTED", fd: FormData) {
  const { user, article } = await articleForEdit(articleId);
  if (!["READY_FOR_REVIEW", "CHANGES_REQUESTED", "APPROVED"].includes(article.status)) {
    throw new Error(`Can't review an article that is ${article.status}`);
  }
  await db.article.update({
    where: { id: articleId },
    data: {
      status: decision,
      reviewNote: str(fd, "note") || null,
      approvedById: decision === "APPROVED" ? user.id : null,
      approvedAt: decision === "APPROVED" ? new Date() : null,
    },
  });
  await logActivity({ actorId: user.id, clientId: article.clientId, action: `article.${decision.toLowerCase()}`, entity: "article", entityId: articleId, after: { note: str(fd, "note") } });
  if (decision === "APPROVED" && geminiConfigured()) afterResponse(() => suggestLinks(articleId).catch(() => 0));
  revalidatePath(`/articles/${articleId}`);
}

export async function pushArticleAction(articleId: string) {
  const { user } = await articleForEdit(articleId);
  try {
    await pushArticle(articleId, user.id);
  } catch {
    // The error is saved on the article (lastPushError) and shown on the review page.
  }
  revalidatePath(`/articles/${articleId}`);
}

// ---------- Review queue (Today page) ----------

export type QueueKind = "keyword" | "topic" | "article" | "review" | "post";
export type QueueDecision = "approve" | "reject" | "undo";

/** One decision from the keyboard review queue. "undo" puts the item back to waiting. */
export async function reviewQueueAction(kind: QueueKind, id: string, decision: QueueDecision): Promise<{ ok: boolean; error?: string }> {
  try {
    const user = await requireUser();
    if (kind === "keyword") {
      const k = await db.keyword.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
      await requireClientAccess(user, k.clientId, "edit");
      const status = decision === "approve" ? "APPROVED" : decision === "reject" ? "REJECTED" : "PENDING";
      await db.keyword.update({ where: { id }, data: { status, approvedById: status === "APPROVED" ? user.id : null } });
      await logActivity({ actorId: user.id, clientId: k.clientId, action: `keyword.${status.toLowerCase()}`, entity: "keyword", entityId: id, after: { count: 1, via: "queue" } });
      revalidatePath(`/clients/${k.clientId}/keywords`);
    } else if (kind === "topic") {
      const t = await db.topic.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
      await requireClientAccess(user, t.clientId, "edit");
      const status = decision === "approve" ? "APPROVED" : decision === "reject" ? "REJECTED" : "GENERATED";
      await db.topic.update({ where: { id }, data: { status, approvedById: status === "APPROVED" ? user.id : null } });
      await logActivity({ actorId: user.id, clientId: t.clientId, action: `topic.${status.toLowerCase()}`, entity: "topic", entityId: id, after: { count: 1, via: "queue" } });
      revalidatePath(`/clients/${t.clientId}/topics`);
    } else if (kind === "review") {
      const r = await db.gbpReview.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
      await requireClientAccess(user, r.clientId, "edit");
      const status = decision === "approve" ? "APPROVED" : decision === "reject" ? "SKIPPED" : "DRAFTED";
      await db.gbpReview.update({ where: { id }, data: { status } });
      await logActivity({ actorId: user.id, clientId: r.clientId, action: `gbp.reply_${status.toLowerCase()}`, entity: "gbpReview", entityId: id, after: { via: "queue" } });
      revalidatePath(`/clients/${r.clientId}/gbp`);
    } else if (kind === "post") {
      const p = await db.gbpPost.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
      await requireClientAccess(user, p.clientId, "edit");
      const status = decision === "approve" ? "APPROVED" : decision === "reject" ? "SKIPPED" : "DRAFTED";
      await db.gbpPost.update({ where: { id }, data: { status } });
      await logActivity({ actorId: user.id, clientId: p.clientId, action: `gbp.post_${status.toLowerCase()}`, entity: "gbpPost", entityId: id, after: { via: "queue" } });
      revalidatePath(`/clients/${p.clientId}/gbp`);
    } else {
      const { article } = await articleForEdit(id);
      if (decision === "reject") return { ok: false, error: "Open the article to request changes with a note." };
      if (decision === "approve" && article.status !== "READY_FOR_REVIEW") return { ok: false, error: "This article was already reviewed." };
      const approve = decision === "approve";
      await db.article.update({ where: { id }, data: { status: approve ? "APPROVED" : "READY_FOR_REVIEW", approvedById: approve ? user.id : null, approvedAt: approve ? new Date() : null } });
      await logActivity({ actorId: user.id, clientId: article.clientId, action: approve ? "article.approved" : "article.ready", entity: "article", entityId: id, after: { via: "queue" } });
      if (approve && geminiConfigured()) afterResponse(() => suggestLinks(id).catch(() => 0));
      revalidatePath(`/articles/${id}`);
    }
    revalidatePath("/", "layout");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- Intake ----------

export async function retrySubmissionAction(submissionId: string, fd: FormData) {
  const user = await requireUser();
  if (user.role === "MEMBER") throw new Error("Only admins can retry submissions");
  const submission = await db.formSubmission.findUniqueOrThrow({ where: { id: submissionId } });
  const clientId = str(fd, "clientId");
  if (submission.form === "KEYWORDS" && clientId) {
    // Fix an unmatched client name: point the stored payload at the chosen client's slug.
    const client = await db.client.findUniqueOrThrow({ where: { id: clientId } });
    const payload = submission.payload as { data: { fields: { key: string; label: string | null; type: string; value: unknown }[] } };
    payload.data.fields = payload.data.fields.filter((f) => (f.label ?? "").toLowerCase() !== "client_slug");
    payload.data.fields.push({ key: "client_slug", label: "client_slug", type: "HIDDEN_FIELDS", value: client.slug });
    const json = payload as unknown as Prisma.InputJsonObject;
    await db.formSubmission.update({ where: { id: submissionId }, data: { payload: json } });
    submission.payload = json as Prisma.JsonObject;
  }
  await processSubmission(submission);
  revalidatePath("/intake");
}

// ---------- Users (Super Admin) ----------

export async function createUserAction(fd: FormData) {
  const admin = await requireAdmin();
  const wanted = (str(fd, "role") || "MEMBER") as Role;
  if (wanted === "SUPER_ADMIN" || (admin.role === "ADMIN" && wanted !== "MEMBER" && wanted !== "ADMIN")) throw new Error("You can't create that role");
  const email = str(fd, "email").toLowerCase();
  const password = str(fd, "password");
  if (!email || password.length < 10) throw new Error("Email and a password of at least 10 characters are required");
  const user = await db.user.create({
    data: { name: str(fd, "name"), email, role: wanted, passwordHash: await bcrypt.hash(password, 12) },
  });
  await logActivity({ actorId: admin.id, action: "user.create", entity: "user", entityId: user.id, after: { email, role: user.role } });
  revalidatePath("/users");
}

export async function updateUserAction(userId: string, fd: FormData) {
  const admin = await requireAdmin();
  const role = str(fd, "role") as Role;
  if (admin.role === "ADMIN") {
    const target = await db.user.findUniqueOrThrow({ where: { id: userId } });
    if (target.role === "SUPER_ADMIN" || role === "SUPER_ADMIN") throw new Error("Only the Super Admin can change a Super Admin");
  }
  const password = str(fd, "password");
  if (userId === admin.id && role !== "SUPER_ADMIN") throw new Error("You can't remove your own Super Admin role");
  await db.user.update({
    where: { id: userId },
    data: {
      role,
      active: userId === admin.id ? true : fd.get("active") === "on",
      ...(password ? { passwordHash: await bcrypt.hash(password, 12) } : {}),
    },
  });
  await logActivity({ actorId: admin.id, action: "user.update", entity: "user", entityId: userId, after: { role, passwordReset: !!password } });
  revalidatePath("/users");
}

// ---------- Access requests ----------

export async function requestAccessAction(fd: FormData) {
  const user = await requireUser();
  if (user.role !== "ADMIN") throw new Error("Only admins can request access to other clients");
  const clientId = str(fd, "clientId");
  if (await canEdit(user, clientId)) throw new Error("You already have access to this client");
  await db.accessRequest.create({
    data: { clientId, requesterId: user.id, access: str(fd, "access") === "EDIT" ? "EDIT" : "VIEW", reason: str(fd, "reason") || null },
  });
  revalidatePath("/access");
}

export async function decideAccessAction(requestId: string, approve: boolean, fd: FormData) {
  const admin = await requireSuperAdmin();
  const req = await db.accessRequest.findUniqueOrThrow({ where: { id: requestId } });
  const expires = str(fd, "expiresAt");
  const expiresAt = expires ? new Date(`${expires}T23:59:59Z`) : null;
  await db.$transaction(async (tx) => {
    await tx.accessRequest.update({
      where: { id: requestId },
      data: { status: approve ? "APPROVED" : "DENIED", decidedById: admin.id, decidedAt: new Date(), expiresAt },
    });
    if (approve) {
      const existing = await tx.clientAssignment.findUnique({ where: { clientId_userId: { clientId: req.clientId, userId: req.requesterId } } });
      // Never downgrade an owner.
      if (!existing || existing.access !== "OWNER") {
        await tx.clientAssignment.upsert({
          where: { clientId_userId: { clientId: req.clientId, userId: req.requesterId } },
          create: { clientId: req.clientId, userId: req.requesterId, access: req.access, grantedById: admin.id, expiresAt },
          update: { access: req.access, grantedById: admin.id, expiresAt },
        });
      }
    }
    await logActivity({ actorId: admin.id, clientId: req.clientId, action: approve ? "access.approve" : "access.deny", entity: "access_request", entityId: requestId }, tx);
  });
  revalidatePath("/access");
}
