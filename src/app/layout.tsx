import type { Metadata } from "next";
import type { CSSProperties, ReactNode } from "react";
import { headers } from "next/headers";
import { effectiveLocale, negotiateLocale } from "../domain/locale";
import { identify } from "../server/principal";
import { operatorInfo } from "../server/operations";
import { DomainError } from "../server/errors";
import { conversationMinWidth, listWidthLimits, paneLayoutScript } from "../domain/pane-layout";
import "./globals.css";
import "../components/operator-device-pairing.css";
export const metadata: Metadata = {
  title: "PostAIngang",
  description: "Less inbox. More done. For personal and team use!",
};
// Applies an explicit appearance choice and the stored layout of the panes before the first paint. Without one,
// the stylesheet follows the operating system through color-scheme.
const themeScript = `try{var t=localStorage.getItem("aidesk:theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;
const paneDimensions = {
  "--list-min": `${String(listWidthLimits.min)}px`,
  "--list-width": `${String(listWidthLimits.fallback)}px`,
  "--conversation-min": `${String(conversationMinWidth)}px`,
} as CSSProperties;
export default async function RootLayout({ children }: { children: ReactNode }) {
  const requestHeaders = new Headers(await headers());
  let locale = negotiateLocale(requestHeaders.get("accept-language"));
  if (requestHeaders.has("cookie") || requestHeaders.has("authorization")) {
    try {
      locale = effectiveLocale(
        (await operatorInfo(await identify(requestHeaders))).locale,
        requestHeaders.get("accept-language"),
      );
    } catch (error) {
      if (!(error instanceof DomainError && error.code === "unauthenticated")) throw error;
    }
  }
  return (
    <html lang={locale} style={paneDimensions} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript + paneLayoutScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
