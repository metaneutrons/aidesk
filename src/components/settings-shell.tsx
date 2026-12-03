"use client";
import { useEffect, useRef, type ComponentType, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { ChevronLeft, ChevronRight } from "lucide-react";
// The frame of the settings: a list of topics on the left, one topic on the right, and on a narrow screen the list and
// the topic one after the other, as the settings of a phone do. A topic has an address of its own (a real link), so
// that it can be opened in a new tab and the browser's back button leads to the topic before.
export interface Topic {
  id: string;
  label: string;
  icon: ComponentType<{ size?: number; "aria-hidden"?: boolean }>;
}
export interface TopicGroup {
  id: string;
  label: string;
  topics: Topic[];
  // What stands between the heading of the group and its topics, such as the choice of the project.
  lead?: ReactNode;
}
// Dirty settings forms subscribe to this event. A listener prevents the
// navigation when a person chooses to keep editing.
export function requestSettingsLeave(detail?: { from?: string; to?: string }): boolean {
  return window.dispatchEvent(
    new CustomEvent("aidesk:settings-leave", { cancelable: true, detail }),
  );
}
export function publishSettingsLocation(address: string): void {
  window.dispatchEvent(new CustomEvent("aidesk:settings-location", { detail: { address } }));
}
export function SettingsShell({
  groups,
  active,
  level,
  href,
  onSelect,
  onBack,
  backLabel,
  heading,
  children,
}: {
  groups: TopicGroup[];
  active: string;
  // On a narrow screen only one of the two parts is shown.
  level: "list" | "topic";
  href: (topic: string) => string;
  onSelect: (topic: string) => void;
  onBack: () => void;
  // What the button that goes back to the list says: the name of the area.
  backLabel: string;
  heading: ReactNode;
  children: ReactNode;
}) {
  const t = useTranslations();
  // A topic opens at its top, whatever the one before was scrolled to. On a
  // phone, focus follows the visible panel and returns to the last topic.
  const detail = useRef<HTMLDivElement>(null);
  const links = useRef(new Map<string, HTMLAnchorElement>());
  const lastTopic = useRef(active);
  useEffect(() => {
    detail.current?.scrollTo({ top: 0 });
    if (level === "topic" && active) lastTopic.current = active;
    if (!window.matchMedia("(max-width: 760px)").matches) return;
    if (level === "topic") {
      detail.current
        ?.querySelector<HTMLElement>(
          ".settings-detail-head h1, .settings-detail-head h2, .settings-detail-head h3",
        )
        ?.focus({ preventScroll: true });
    } else {
      (links.current.get(lastTopic.current) ?? links.current.get(active))?.focus({
        preventScroll: true,
      });
    }
  }, [active, level]);
  return (
    <div className="settings-layout" data-level={level}>
      <aside className="settings-list" aria-label={t("settingsTopics")}>
        {groups.map((group) => (
          <section key={group.id} aria-labelledby={`settings-group-${group.id}`}>
            <h2 id={`settings-group-${group.id}`} className="settings-group-title">
              {group.label}
            </h2>
            {group.lead}
            <ul>
              {group.topics.map((topic) => (
                <li key={topic.id}>
                  <a
                    className="settings-topic"
                    href={href(topic.id)}
                    data-settings-topic={topic.id}
                    aria-current={topic.id === active ? "page" : undefined}
                    ref={(element) => {
                      if (element) links.current.set(topic.id, element);
                      else links.current.delete(topic.id);
                    }}
                    onClick={(event) => {
                      // A click with a modifier key opens the link as the browser does it.
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)
                        return;
                      event.preventDefault();
                      if (!requestSettingsLeave({ from: active, to: topic.id })) return;
                      onSelect(topic.id);
                    }}
                  >
                    <span className="settings-topic-icon">
                      <topic.icon size={16} aria-hidden />
                    </span>
                    <span>{topic.label}</span>
                    <ChevronRight className="settings-topic-chevron" size={16} aria-hidden />
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </aside>
      <div className="settings-detail" ref={detail}>
        <button
          type="button"
          className="settings-back"
          onClick={() => {
            if (requestSettingsLeave({ from: active })) onBack();
          }}
        >
          <ChevronLeft size={18} aria-hidden />
          {backLabel}
        </button>
        <div className="settings-detail-body" data-topic={active}>
          <header className="settings-detail-head">{heading}</header>
          {children}
        </div>
      </div>
    </div>
  );
}
