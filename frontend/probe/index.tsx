/** The probe: the whole edition, and a page at #/probe to measure the platform with. Built only by
 *  `npm run build:anna:probe`, pushed only to a private draft, opened by whoever measures. */
import type { RouteObject } from "react-router";
import { note } from "./log";
import { ProbePage } from "./Page";
import { noteOpening } from "./windows";

/** What the build checks look for: in this build's script, and in no other's. */
const PROBE_MARK = "evermind-platform-probe";

if (typeof document !== "undefined") {
  document.documentElement.dataset.probe = PROBE_MARK;
  // Every opening of the app, whatever page it opens on.
  noteOpening().catch((error: unknown) =>
    note({ step: "opening", state: "failed", code: (error as { code?: unknown } | null)?.code ?? null }));
}

export const probeRoutes: RouteObject[] = [{ path: "/probe", Component: ProbePage }];
