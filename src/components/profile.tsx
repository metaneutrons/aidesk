"use client";
import { useEffect, useId, useState } from "react";
import { SettingsLoadState, useSettingsResource } from "./settings-resource";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { Actions, Group, Row } from "./form";
// The name and the signature that the replies of the signed-in operator carry. Each person sets their own.
const profileSchema = z.object({
  name: z.string(),
  displayName: z.string().nullable(),
  signature: z.string().nullable(),
  timeZone: z.string().nullable(),
});
export function Profile() {
  const t = useTranslations();
  const router = useRouter();
  const titleId = useId();
  const [stored, setStored] = useState<z.infer<typeof profileSchema> | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [signature, setSignature] = useState("");
  const [timeZone, setTimeZone] = useState("");
  const [message, setMessage] = useState<"saved" | "error" | null>(null);
  const show = (profile: z.infer<typeof profileSchema>) => {
    setStored(profile);
    setDisplayName(profile.displayName ?? "");
    setSignature(profile.signature ?? "");
    setTimeZone(profile.timeZone ?? "");
  };
  const resource = useSettingsResource("/api/v1/me/profile", profileSchema);
  useEffect(() => {
    if (resource.data) show(resource.data);
  }, [resource.data]);
  if (!stored || resource.problem)
    return (
      <SettingsLoadState
        title={t("profileTitle")}
        problem={resource.problem}
        retry={resource.load}
      />
    );
  const changed =
    displayName.trim() !== (stored.displayName ?? "") ||
    signature.trim() !== (stored.signature ?? "") ||
    timeZone.trim() !== (stored.timeZone ?? "");
  return (
    <section className="connections profile" aria-labelledby={`${titleId}-title`}>
      <h3 id={`${titleId}-title`}>{t("profileTitle")}</h3>
      <p className="muted">{t("profileHint")}</p>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void (async () => {
            setMessage(null);
            const response = await fetch("/api/v1/me/profile", {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                displayName,
                signature,
                timeZone: timeZone.trim() === "" ? null : timeZone.trim(),
              }),
            }).catch(() => null);
            const parsed = response?.ok ? profileSchema.safeParse(await response.json()) : null;
            if (parsed?.success) {
              show(parsed.data);
              setMessage("saved");
              // Times in the desk are shown in the zone that was just set.
              if (parsed.data.timeZone !== stored.timeZone) router.refresh();
            } else setMessage("error");
          })();
        }}
      >
        <Group>
          <Row label={t("profileDisplayName")}>
            {(props) => (
              <input
                {...props}
                value={displayName}
                maxLength={100}
                placeholder={stored.name}
                onChange={(event) => {
                  setDisplayName(event.target.value);
                }}
              />
            )}
          </Row>
          <Row label={t("profileSignature")} stacked>
            {(props) => (
              <textarea
                {...props}
                value={signature}
                maxLength={2000}
                rows={4}
                onChange={(event) => {
                  setSignature(event.target.value);
                }}
              />
            )}
          </Row>
          <Row label={t("profileTimeZone")} hint={t("profileTimeZoneHint")}>
            {(props) => (
              <>
                <input
                  {...props}
                  list={`${titleId}-zones`}
                  value={timeZone}
                  maxLength={64}
                  placeholder={t("profileTimeZoneDevice")}
                  onChange={(event) => {
                    setTimeZone(event.target.value);
                  }}
                />
                <datalist id={`${titleId}-zones`}>
                  {Intl.supportedValuesOf("timeZone").map((zone) => (
                    <option key={zone} value={zone} />
                  ))}
                </datalist>
              </>
            )}
          </Row>
        </Group>
        <Actions
          status={
            message && (
              <span className={message === "error" ? "error" : undefined}>
                {t(message === "saved" ? "profileSaved" : "profileError")}
              </span>
            )
          }
        >
          <button className="primary" type="submit" disabled={!changed}>
            {t("profileSave")}
          </button>
        </Actions>
      </form>
    </section>
  );
}
