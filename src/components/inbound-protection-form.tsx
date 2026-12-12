"use client";
import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  authenticationSources,
  checkModes,
  type AuthenticationSettings,
  type CheckMode,
  type InboundKind,
  type InboundProtection,
} from "../domain/inbound-protection";
import { Group, Row, Segmented } from "./form";
// The protection of an inbound connection against spam, as part of its form. What the channel can check
// is said above the rows, because a check that the channel cannot run is pointless to switch on.
const methods = ["dmarc", "spf", "dkim", "arc"] as const;
const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
export function InboundProtectionFields({
  kind,
  value,
  onChange,
}: {
  kind: InboundKind;
  value: InboundProtection;
  onChange: (next: InboundProtection) => void;
}) {
  const t = useTranslations();
  const auth = value.authentication;
  // The lists as typed, so that an empty line being written is not taken away; the setting gets the
  // entries without empty lines.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const set = (patch: Partial<AuthenticationSettings>) => {
    onChange({ ...value, authentication: { ...auth, ...patch } });
  };
  const list = (field: "authservIds" | "receivedBy" | "trustedForwarders", hint: string) => (
    <Row label={t(`protection_${field}`)} hint={hint} stacked>
      {(props) => (
        <textarea
          {...props}
          rows={2}
          value={drafts[field] ?? auth[field].join("\n")}
          onChange={(event) => {
            setDrafts({ ...drafts, [field]: event.target.value });
            set({ [field]: lines(event.target.value) });
          }}
        />
      )}
    </Row>
  );
  return (
    <Group title={t("protectionTitle")} note={t(`protectionChannel_${kind}`)}>
      <Row label={t("protection_source")} hint={t(`protectionSourceHint_${auth.source}`)}>
        {() => (
          <Segmented
            label={t("protection_source")}
            value={auth.source}
            options={authenticationSources.map((source) => ({
              value: source,
              label: t(`protectionSource_${source}`),
            }))}
            onChange={(source) => {
              set({ source });
            }}
          />
        )}
      </Row>
      {methods.map((method) => (
        <Row key={method} label={t(`protection_${method}`)} hint={t(`protectionHint_${method}`)}>
          {() => (
            <Segmented<CheckMode>
              label={t(`protection_${method}`)}
              value={auth[method]}
              options={checkModes.map((mode) => ({
                value: mode,
                label: t(`protectionMode_${mode}`),
              }))}
              onChange={(mode) => {
                set({ [method]: mode });
              }}
            />
          )}
        </Row>
      ))}
      {auth.source === "upstream" && list("authservIds", t("protectionListHint_authservIds"))}
      {auth.source === "aidesk" &&
        kind !== "smtp" &&
        auth.spf !== "off" &&
        list("receivedBy", t("protectionListHint_receivedBy"))}
      {auth.arc !== "off" && list("trustedForwarders", t("protectionListHint_trustedForwarders"))}
    </Group>
  );
}
