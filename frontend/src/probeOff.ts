import type { RouteObject } from "react-router";

/** What every build but the probe's gets for its routes: none. The probe's own build puts its page
 *  here instead (vite.config.ts), so that nothing of it reaches any other. */
export const probeRoutes: RouteObject[] = [];
