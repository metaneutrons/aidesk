"use client";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { Mention } from "./mention-picker";

const savedDraft = z.object({
  audience: z.enum(["reply", "note"]),
  reply: z.string(),
  note: z.string(),
  mentions: z.array(z.object({ id: z.string(), name: z.string() })),
});
type Draft = z.infer<typeof savedDraft>;
const empty: Draft = { audience: "reply", reply: "", note: "", mentions: [] };

export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    // The current session can still use the in-memory value.
    return false;
  }
}

function loadDraft(key: string) {
  const stored = readPreference(`${key}:v2`);
  if (stored) {
    try {
      const parsed = savedDraft.safeParse(JSON.parse(stored));
      if (parsed.success) return { draft: parsed.data, legacy: null };
    } catch {
      // Recover the previous format if it is still available.
    }
  }
  const legacy = readPreference(key);
  return { draft: empty, legacy: legacy === "" ? null : legacy };
}

export function useTicketDraft(operator: string, ticket: string | null) {
  const key = ticket === null ? null : `aidesk:${operator}:${ticket}:draft`;
  const memory = useRef(new Map<string, ReturnType<typeof loadDraft>>());
  const [stored, setStored] = useState<ReturnType<typeof loadDraft> & { key: string }>();
  useEffect(() => {
    if (key === null) return;
    const next = memory.current.get(key) ?? loadDraft(key);
    memory.current.set(key, next);
    setStored({ key, ...next });
  }, [key]);

  const current = stored?.key === key ? stored : undefined;
  const draft = current?.draft ?? empty;
  function update(change: (draft: Draft, legacy: string | null) => Draft, chooseAudience = false) {
    if (key === null) return;
    const previous = memory.current.get(key) ?? loadDraft(key);
    if (previous.legacy && !chooseAudience) return;
    const next = { draft: change(previous.draft, previous.legacy), legacy: null };
    memory.current.set(key, next);
    setStored((value) => (value?.key === key ? { key, ...next } : value));
    const persisted = writePreference(`${key}:v2`, JSON.stringify(next.draft));
    if (persisted && previous.legacy) writePreference(key, null);
  }
  return {
    internal: draft.audience === "note",
    text: current?.legacy ?? draft[draft.audience],
    mentions: draft.mentions,
    ready: current !== undefined,
    needsAudience: Boolean(current?.legacy),
    setAudience: (audience: Draft["audience"]) => {
      update(
        (before, legacy) => ({ ...before, audience, [audience]: legacy ?? before[audience] }),
        true,
      );
    },
    edit: (text: string) => {
      update((before) => ({ ...before, [before.audience]: text }));
    },
    addMention: (person: Mention) => {
      update((before) => ({
        ...before,
        mentions: [...before.mentions, person],
        note: `${before.note}${before.note && !/\s$/.test(before.note) ? " " : ""}@${person.name} `,
      }));
    },
    removeMention: (id: string) => {
      update((before) => ({
        ...before,
        mentions: before.mentions.filter((person) => person.id !== id),
      }));
    },
    clearSyncedText: (audience: Draft["audience"]) => {
      update((before) => ({ ...before, [audience]: "" }));
    },
    clearSent: (audience: Draft["audience"], text: string, synced = false) => {
      update((before) =>
        before[audience] === text || (synced && before[audience] === "")
          ? { ...before, [audience]: "", ...(audience === "note" ? { mentions: [] } : {}) }
          : before,
      );
    },
  };
}
