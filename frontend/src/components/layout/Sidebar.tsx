import { clsx } from "clsx";
import { Flame, MessagesSquare, Settings, UserRound } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Mark } from "@/components/ui/Mark";
import { useT } from "@/i18n/useT";
import { LanguageSelect } from "./LanguageSelect";

/** The pages, for this and for the phone's bar. */
export const LINKS = [
  { href: "/", key: "nav.discover", icon: Flame, exact: true },
  { href: "/chat", key: "nav.conversations", icon: MessagesSquare },
  { href: "/personas", key: "nav.personas", icon: UserRound },
  { href: "/settings", key: "nav.settings", icon: Settings },
];

export function Sidebar() {
  const { pathname } = useLocation();
  const t = useT();
  return (
    <aside className="hidden w-56 shrink-0 flex-col border-r border-ink-700 bg-ink-900/70 pt-(--edge-top) pb-(--edge-bottom) md:flex">
      {/* The link is what winks the mark: over the word Evermind too, and from the keyboard. */}
      <Link to="/" className="flex items-center gap-2.5 px-5 pt-6 pb-7">
        <Mark decorative className="h-7 w-7 shrink-0 text-ember-400" />
        <span className="font-display text-2xl font-semibold tracking-tight">Evermind</span>
      </Link>

      <nav className="flex flex-col gap-1 px-3">
        {LINKS.map(({ href, key, icon: Icon, exact }) => {
          const active = exact ? pathname === href : pathname.startsWith(href);
          return (
            <Link
              key={href}
              to={href}
              className={clsx(
                "flex items-center gap-3 rounded-lg px-3 py-2.5 text-[0.95rem] transition-colors",
                active
                  ? "bg-ember-glow font-display font-semibold text-ember-300"
                  : "text-mist hover:bg-ink-800 hover:text-parchment",
              )}
            >
              <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2 : 1.7} />
              {t(key)}
            </Link>
          );
        })}
      </nav>

      <div className="mt-auto flex flex-col gap-3 px-5 pb-5">
        <LanguageSelect compact />
        <p className="text-xs leading-relaxed text-mist-dim">{t("nav.tagline")}</p>
      </div>
    </aside>
  );
}
