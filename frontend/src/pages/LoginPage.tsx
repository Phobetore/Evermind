import { useAccess, type LoginState } from "@/components/layout/Access";
import { Mark } from "@/components/ui/Mark";
import { data } from "@/data";
import { DataError } from "@/data/errors";
import { useT } from "@/i18n/useT";
import { describeError } from "@/lib/errors";
import { focusInPlace } from "@/lib/fieldInSight";
import { KeyRound, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router";

/** `from` when it is a path of this app, "/" otherwise. Read as the browser reads an address, which
 *  drops tabs and line breaks and takes "\" for "/": "/\host" and "/<tab>/host" are "//host",
 *  another site, which the router refuses by throwing, and the login would break on it. */
function ownPath(asked: string): string {
  const here = "http://evermind.invalid";
  try {
    return asked.startsWith("/") && new URL(asked, here).origin === here ? asked : "/";
  } catch {
    return "/";
  }
}

export function LoginPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  // Sent here because this device's session ended elsewhere: a first visit, or a sign-out asked for
  // here, says nothing.
  const ended = (useLocation().state as LoginState)?.ended === true;
  const { status, refresh } = useAccess();
  const t = useT();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const from = ownPath(params.get("from") ?? "");
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Below the sentence that says why, the field takes the focus where it is: brought into sight, on
    // a small screen with very large text it would scroll the start of that sentence off the top.
    if (ended && field.current) focusInPlace(field.current);
    else field.current?.focus();
  }, [ended]);

  // Nothing to unlock: no password is set, or this device is already in.
  if (!data.access || (status && (!status.enabled || status.authenticated))) {
    return <Navigate to={from} replace />;
  }
  const access = data.access;

  async function unlock(event: React.FormEvent) {
    event.preventDefault();
    if (!password || checking) return;
    setChecking(true);
    setError(null);
    try {
      await access.login(password);
      const fresh = await refresh();
      if (fresh.enabled && !fresh.authenticated) {
        // The password was taken and the session cookie refused: going on would land here again, silently.
        setError(t("login.cookieRefused"));
        setChecking(false);
        return;
      }
      navigate(from, { replace: true });
    } catch (e) {
      setError(describeError(e, t));
      // A wrong password is spent; after any other failure it is kept, to be sent again.
      if (e instanceof DataError && e.kind === "wrong_password") setPassword("");
      setChecking(false);
    }
  }

  return (
    // Fixed overlay: AppShell still draws the sidebar behind this page. It scrolls, from the top, when
    // very large text makes the page taller than the screen; its gutters do not grow with the text.
    <div className="fixed inset-0 z-50 overflow-y-auto bg-ink-950">
      <div
        className="pointer-events-none fixed inset-0 opacity-70"
        style={{
          backgroundImage:
            "radial-gradient(700px 420px at 50% 12%, rgba(226,154,62,0.10), transparent 62%)," +
            "radial-gradient(620px 460px at 50% 100%, rgba(139,102,179,0.09), transparent 58%)",
        }}
      />

      <div className="relative flex min-h-full items-center justify-center pt-[calc(2rem+var(--edge-top))] pr-[calc(min(1.5rem,24px)+var(--edge-right))] pb-[calc(2rem+var(--edge-bottom))] pl-[calc(min(1.5rem,24px)+var(--edge-left))]">
        <div className="w-full max-w-sm animate-rise">
          <div className="mb-9 flex flex-col items-center text-center">
            {/* Turning while the password is checked: the one moment the whole page is Evermind waiting on itself. */}
            <Mark decorative busy={checking} className="mb-4 h-11 w-11 text-ember-400" />
            <h1 className="font-display text-4xl font-semibold tracking-tight">Evermind</h1>
            <p className="mt-2 text-sm leading-relaxed text-mist">{t("login.tagline")}</p>
          </div>

          <form onSubmit={unlock} className="panel p-[min(1.5rem,24px)]">
            {ended && (
              <p role="alert" className="mb-4 break-words rounded-lg border border-ember-600/40 bg-ember-glow px-3 py-2 text-sm leading-relaxed text-ember-300">
                {t("login.ended")}
              </p>
            )}
            <label className="ui-label mb-2 block" htmlFor="gate-password">
              {t("login.passwordLabel")}
            </label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-dim" />
              <input
                ref={field}
                id="gate-password"
                type="password"
                className="field pl-9"
                value={password}
                autoComplete="current-password"
                placeholder="••••••••"
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
              />
            </div>

            {error && (
              <p className="mt-3 rounded-lg border border-blood/40 bg-blood/10 px-3 py-2 text-sm text-blood animate-fade">
                {error}
              </p>
            )}

            <button
              type="submit"
              className="btn btn-primary mt-4 w-full"
              disabled={!password || checking}
            >
              {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : t("login.enterButton")}
            </button>
          </form>

          <p className="mt-5 text-center text-[0.7rem] leading-relaxed text-mist-dim">
            {t("login.localAccessNote")}
          </p>
        </div>
      </div>
    </div>
  );
}
