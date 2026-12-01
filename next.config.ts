import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
// Bind mounts from a VM (for example Colima/virtiofs) may not deliver file
// events into the container; the development stack then polls instead.
const pollIntervalMs = Number(process.env.NEXT_WATCH_POLL_MS) || undefined;
const config: NextConfig = {
  ...(pollIntervalMs ? { watchOptions: { pollIntervalMs } } : {}),
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  output: "standalone",
  poweredByHeader: false,
  // The development indicator lies over the first tab of the menu on a phone and over controls in the tests; it has
  // no effect on a production build.
  devIndicators: false,
  // The sandbox of the file extraction builds its code with esbuild at run time. A route that reaches
  // it (the worker tick) must not have the compiler and its binary bundled.
  serverExternalPackages: ["esbuild"],
  experimental: { serverActions: { bodySizeLimit: "2mb" } },
  // A ticket has its own address, /tickets/<id>, but the desk is one page. Serving that address from the page of the
  // desk keeps the desk mounted when the client switches tickets with the history API and Next refreshes the page:
  // a page of its own would be a different route, and the refresh would mount the whole desk anew.
  rewrites() {
    return Promise.resolve({
      beforeFiles: [{ source: "/tickets/:ticketId", destination: "/?deskTicket=:ticketId" }],
      afterFiles: [],
      fallback: [],
    });
  },
};
export default createNextIntlPlugin("./src/i18n/request.ts")(config);
