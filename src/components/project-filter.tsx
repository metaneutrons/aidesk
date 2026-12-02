"use client";
import { Popover } from "@base-ui/react/popover";
import { Check, ChevronDown, Layers3 } from "lucide-react";
import { useTranslations } from "next-intl";

interface Project {
  id: string;
  name: string;
  color: string;
}

export function ProjectFilter({
  projects,
  selected,
  onChange,
}: {
  projects: Project[];
  selected: string[];
  onChange: (selection: string[]) => void;
}) {
  const t = useTranslations();
  const names = projects
    .filter((project) => selected.includes(project.id))
    .map((project) => project.name);
  return (
    <div className="project-filter">
      <Popover.Root>
        <Popover.Trigger className="secondary filter-trigger">
          <Layers3 size={16} aria-hidden />
          <span className="filter-label">{names.length ? names.join(", ") : t("allProjects")}</span>
          <ChevronDown size={14} aria-hidden />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="filter-positioner"
          >
            <Popover.Popup className="filter-menu" aria-label={t("allProjects")}>
              <button
                type="button"
                onClick={() => {
                  onChange([]);
                }}
              >
                {t("allProjects")}
                {!selected.length && <Check size={14} aria-hidden />}
              </button>
              {projects.map((project) => (
                <label key={project.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(project.id)}
                    onChange={(event) => {
                      onChange(
                        event.target.checked
                          ? [...selected, project.id]
                          : selected.filter((id) => id !== project.id),
                      );
                    }}
                  />
                  <i style={{ background: project.color }} />
                  {project.name}
                </label>
              ))}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
