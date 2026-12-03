"use client";
import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";

// Every settings panel has its own draft, but one navigation event should show
// one confirmation even when several panels contain changes.
const prompted = new WeakSet<Event>();

export function useSettingsLeaveGuard(dirty: boolean) {
  const t = useTranslations();
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;

  useEffect(() => {
    const leave = (event: Event) => {
      if (!dirtyNow.current || prompted.has(event)) return;
      prompted.add(event);
      if (!window.confirm(t("settingsLeaveConfirm"))) event.preventDefault();
    };
    const unload = (event: BeforeUnloadEvent) => {
      if (!dirtyNow.current) return;
      event.preventDefault();
    };

    window.addEventListener("aidesk:settings-leave", leave);
    window.addEventListener("beforeunload", unload);
    return () => {
      window.removeEventListener("aidesk:settings-leave", leave);
      window.removeEventListener("beforeunload", unload);
    };
  }, [t]);
}
