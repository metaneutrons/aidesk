"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { z } from "zod";

export type LoadProblem = "denied" | "error" | null;

export function useSettingsResource<T>(url: string, schema: z.ZodType<T>) {
  const [data, setData] = useState<T | null>(null);
  const [problem, setProblem] = useState<LoadProblem>(null);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const current = ++sequence.current;
    const response = await fetch(url, { cache: "no-store" }).catch(() => null);
    const parsed = response?.ok ? schema.safeParse(await response.json().catch(() => null)) : null;
    if (current !== sequence.current) return;
    if (parsed?.success) {
      setData(parsed.data);
      setProblem(null);
    } else {
      setProblem(response?.status === 403 ? "denied" : "error");
    }
  }, [schema, url]);
  useEffect(() => {
    setData(null);
    setProblem(null);
    void load();
    return () => {
      sequence.current++;
    };
  }, [load]);
  return { data, load, problem };
}

export function SettingsLoadState({
  title,
  problem,
  retry,
}: {
  title: string;
  problem: LoadProblem;
  retry: () => void | Promise<void>;
}) {
  const t = useTranslations();
  return (
    <section aria-label={title} className="connections">
      <h3>{title}</h3>
      {problem ? (
        <>
          <p className="error" role="alert">
            {t(problem === "denied" ? "settingsNoAccess" : "settingsLoadFailed")}
          </p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              void retry();
            }}
          >
            {t("retryLoad")}
          </button>
        </>
      ) : (
        <p role="status">{t("operatorDevicesLoading")}</p>
      )}
    </section>
  );
}
