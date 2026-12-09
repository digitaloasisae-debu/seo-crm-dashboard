import Link from "next/link";
import { requireUser } from "@/lib/session";
import { checkGeminiAction, logoutAction } from "../actions";
import { GEMINI_TOPUP_URL, geminiAlert } from "@/lib/service-alerts";
import { SubmitButton } from "@/components/submit-button";
import { fmtDate } from "@/lib/utils";
import { SideNav, type NavItem } from "@/components/nav";
import { Icon } from "@/components/icons";
import { Logo } from "@/components/logo";
import { Celebrate } from "@/components/celebrate";
import { CommandMenu, SearchButton, ThemeToggle, Toaster } from "@/components/shell";
import { db } from "@/lib/db";
import { liveClientScope as clientScope } from "@/lib/access";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const nav: NavItem[] = [
    { href: "/", label: "Today", icon: "inbox" },
    { href: "/clients", label: "Clients", icon: "briefcase" },
    { href: "/seo", label: "SEO overview", icon: "chart" },
    { href: "/prospect", label: "Audit any website", icon: "search" },
    ...(user.role !== "MEMBER"
      ? ([
          { href: "/intake", label: "Intake", icon: "zap", group: "Admin" },
          { href: "/access", label: "Access", icon: "key", group: "Admin" },
          { href: "/users", label: "Team", icon: "users", group: "Admin" },
        ] as NavItem[])
      : []),
    ...(user.role === "SUPER_ADMIN"
      ? ([
          { href: "/social", label: "Social", icon: "message", group: "Admin" },
          { href: "/sop", label: "SOP", icon: "check", group: "Admin" },
          { href: "/google", label: "Google", icon: "globe", group: "Admin" },
          { href: "/import", label: "Import", icon: "upload", group: "Admin" },
        ] as NavItem[])
      : []),
  ];
  const scope = { client: clientScope(user, "edit") };
  const [clients, waiting, aiAlert] = await Promise.all([
    db.client.findMany({ where: clientScope(user), select: { id: true, name: true, siteUrl: true }, orderBy: { name: "asc" } }),
    Promise.all([
      db.keyword.count({ where: { ...scope, status: "PENDING" } }),
      db.topic.count({ where: { ...scope, status: "GENERATED" } }),
      db.article.count({ where: { ...scope, status: "READY_FOR_REVIEW" } }),
      db.gbpReview.count({ where: { ...scope, status: "DRAFTED" } }),
      db.gbpPost.count({ where: { ...scope, status: "DRAFTED" } }),
    ]).then((n) => n.reduce((a, b) => a + b, 0)),
    geminiAlert(),
  ]);
  nav[0].badge = waiting;
  const initials = user.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  return (
    <div className="min-h-screen md:flex">
      <aside className="rf-side print:hidden relative z-10 border-b md:sticky md:top-0 md:flex md:h-screen md:w-60 md:shrink-0 md:flex-col md:border-r md:border-b-0">
        <div className="flex items-center justify-between px-5 py-4">
          <Link href="/" className="transition-opacity hover:opacity-80">
            <Logo size={26} />
          </Link>
          <div className="rf-side-btn rounded-md md:hidden [&_button]:!text-inherit [&_button:hover]:!bg-transparent"><ThemeToggle /></div>
        </div>
        <div className="md:flex-1 md:overflow-y-auto">
          <SideNav items={nav} />
        </div>
        <div className="hidden items-center gap-1 border-t border-slate-200 p-3 md:flex">
          <Link href="/profile" data-tip="Your profile and password" className="rf-side-hover group flex min-w-0 flex-1 items-center gap-2.5 rounded-md p-1.5 transition-colors">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#f2b544] text-[11px] font-semibold text-[#3a2600]">
              {initials}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] leading-tight font-medium text-slate-900">{user.name}</span>
              <span className="rf-side-muted block text-[11px] leading-tight capitalize">{user.role.replace("_", " ").toLowerCase()}</span>
            </span>
          </Link>
          <form action={logoutAction}>
            <button aria-label="Sign out" data-tip="Sign out" className="rf-side-btn flex h-8 w-8 cursor-pointer items-center justify-center rounded-md transition-colors">
              <Icon name="logout" className="h-4 w-4" />
            </button>
          </form>
        </div>
      </aside>
      <Celebrate />
      <Toaster />
      <CommandMenu clients={clients.map((c) => ({ id: c.id, name: c.name, site: c.siteUrl }))} links={nav.map((n) => ({ href: n.href, label: n.label, icon: n.icon }))} />
      <div className="rf-main min-w-0 flex-1">
        <div className="rf-glass-bar sticky top-0 z-20 hidden print:!hidden items-center gap-3 border-b px-8 py-2.5 md:flex">
          <SearchButton />
          <div className="ml-auto flex items-center gap-2">
            <ThemeToggle />
          </div>
        </div>
        <div className="px-4 pt-3 md:hidden print:hidden"><SearchButton /></div>
        {aiAlert && (
          <div role="alert" className="mx-4 mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 md:mx-8 print:hidden">
            <Icon name="alert" className="h-5 w-5 shrink-0" />
            <div className="min-w-0 flex-1">
              <b>Gemini credit has run out.</b> Blogs, topics, rewrites and social posts can&apos;t be generated until it&apos;s topped up.
              <span className="block text-xs text-red-700/80">First seen {fmtDate(new Date(aiAlert.since))} · last seen {new Date(aiAlert.lastAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })} · from {aiAlert.source}</span>
            </div>
            {user.role !== "MEMBER" ? (
              <div className="flex items-center gap-2">
                <a href={GEMINI_TOPUP_URL} target="_blank" rel="noreferrer" className="btn-primary">Top up in Google AI Studio</a>
                <form action={checkGeminiAction}><SubmitButton className="btn-secondary">I&apos;ve topped up, check again</SubmitButton></form>
              </div>
            ) : (
              <span className="text-xs">Ask an admin to top up.</span>
            )}
          </div>
        )}
        <main className="page-enter mx-auto w-full max-w-6xl p-4 md:px-8 md:pt-6 md:pb-12">{children}</main>
      </div>
    </div>
  );
}
