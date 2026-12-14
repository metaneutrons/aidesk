import type { CSSProperties } from "react";

const hexColor = /^#[\da-f]{6}$/i;

export function assignmentInitials(name: string): string {
  const words = name.split(" · ")[0]?.trim().split(/\s+/) ?? [];
  return [words[0], words.length > 1 ? words.at(-1) : undefined]
    .map((word) => word?.[0])
    .join("")
    .toLocaleUpperCase();
}

// Pick black or white text by relative luminance. This keeps the initials legible
// across the full range of custom colors without putting the assignee's name on
// the color itself.
export function assignmentAvatarStyle(color: string | null | undefined): CSSProperties | undefined {
  if (!color || !hexColor.test(color)) return undefined;
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return { backgroundColor: color, color: luminance > 0.179 ? "#000000" : "#ffffff" };
}
