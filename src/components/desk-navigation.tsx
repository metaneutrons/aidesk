"use client";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { PanelLeft, X } from "lucide-react";
import { useTranslations } from "next-intl";

const compactQuery = "(max-width: 760px)";
const sidebarID = "desk-folders";

function watchCompact(change: () => void) {
  const media = window.matchMedia(compactQuery);
  media.addEventListener("change", change);
  return () => {
    media.removeEventListener("change", change);
  };
}

export function useDeskNavigation() {
  const compact = useSyncExternalStore(
    watchCompact,
    () => window.matchMedia(compactQuery).matches,
    () => false,
  );
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!compact && mobileOpen) setMobileOpen(false);
    if (compact && mobileOpen && element && !element.open) element.showModal();
  }, [compact, mobileOpen]);

  function close() {
    if (!mobileOpen) return;
    dialog.current?.close();
    setMobileOpen(false);
    if (compact) trigger.current?.focus({ preventScroll: true });
  }

  return {
    compact,
    collapsed,
    dialog,
    trigger,
    close,
    open: compact ? mobileOpen : !collapsed,
    toggle: () => {
      if (compact) {
        if (mobileOpen) close();
        else setMobileOpen(true);
      } else setCollapsed((value) => !value);
    },
  };
}

export function DeskNavigationToggle({
  navigation,
}: {
  navigation: ReturnType<typeof useDeskNavigation>;
}) {
  const t = useTranslations();
  const label = t(navigation.open ? "foldersHide" : "foldersShow");
  return (
    <button
      ref={navigation.trigger}
      type="button"
      className="icon-button folder-toggle"
      aria-label={label}
      aria-expanded={navigation.open}
      aria-controls={sidebarID}
      title={label}
      onClick={navigation.toggle}
    >
      <PanelLeft size={18} aria-hidden />
    </button>
  );
}

export function DeskNavigation({
  navigation,
  children,
}: {
  navigation: ReturnType<typeof useDeskNavigation>;
  children: ReactNode;
}) {
  const t = useTranslations();
  if (!navigation.compact)
    return (
      <aside className="sidebar" id={sidebarID} hidden={navigation.collapsed}>
        {children}
      </aside>
    );
  return (
    <dialog
      className="folder-dialog"
      id={sidebarID}
      ref={navigation.dialog}
      aria-labelledby="desk-folders-title"
      onClose={navigation.close}
      onClick={(event) => {
        if (event.target === event.currentTarget) navigation.close();
      }}
    >
      <aside className="sidebar">
        <header className="folder-dialog-header">
          <h2 id="desk-folders-title">{t("folders")}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={t("close")}
            onClick={navigation.close}
          >
            <X size={18} aria-hidden />
          </button>
        </header>
        {children}
      </aside>
    </dialog>
  );
}
