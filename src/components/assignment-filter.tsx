"use client";
import { Popover } from "@base-ui/react/popover";
import { Bot, Check, ChevronDown, UserRound, UserRoundMinus, UsersRound } from "lucide-react";
import { useTranslations } from "next-intl";

interface Props {
  choices: ReadonlyMap<string, string>;
  value: string;
  onChange: (value: string) => void;
}

export function AssignmentFilter({ choices, value, onChange }: Props) {
  const t = useTranslations();
  const scopes = new Map([
    ["", t("filterAll")],
    ["mine", t("assignedMine")],
    ["unassigned", t("assigneeNone")],
    ["others", t("assignedOthers")],
    ["agents", t("assignedAgents")],
  ]);
  const icon = (key: string) =>
    key === "agents" || key.startsWith("agent:")
      ? Bot
      : key === "unassigned"
        ? UserRoundMinus
        : key === "others" || !key
          ? UsersRound
          : UserRound;
  const Icon = icon(value);
  const label =
    (value ? (scopes.get(value) ?? choices.get(value)) : undefined) ?? t("assignmentFilter");
  function option(key: string, name: string) {
    const Glyph = icon(key);
    return (
      <Popover.Close
        key={key}
        type="button"
        data-assignment={key}
        aria-pressed={key === value}
        onClick={() => {
          if (key !== value) onChange(key);
        }}
      >
        <Glyph size={16} aria-hidden />
        <span>{name}</span>
        {value === key && <Check size={16} aria-hidden />}
      </Popover.Close>
    );
  }
  return (
    <Popover.Root>
      <Popover.Trigger
        className="secondary assignment-filter"
        data-active={Boolean(value)}
        aria-label={value ? t("assignmentFilter") + " · " + label : t("assignmentFilter")}
        title={label}
      >
        <Icon size={16} aria-hidden />
        <span>{label}</span>
        <ChevronDown size={14} aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="filter-positioner"
        >
          <Popover.Popup className="filter-menu assignment-menu" aria-label={t("assignmentFilter")}>
            <strong>{t("assignmentFilter")}</strong>
            {[...scopes].map(([key, name]) => option(key, name))}
            {["user:", "agent:"].map((prefix) => {
              const entries = [...choices].filter(([key]) => key.startsWith(prefix));
              if (!entries.length) return null;
              return (
                <section key={prefix}>
                  <strong>{t(prefix === "user:" ? "assigneePeople" : "assigneeAgents")}</strong>
                  {entries.map(([key, name]) => option(key, name))}
                </section>
              );
            })}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
