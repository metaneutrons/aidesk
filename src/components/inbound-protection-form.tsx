"use client";
import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  authenticationSources,
  checkModes,
  filterLevels,
  filterServices,
  filterThresholds,
  noFilter,
  noMalwareScan,
  type AuthenticationSettings,
  type FilterSettings,
  type MalwareSettings,
  type CheckMode,
  type InboundKind,
  type InboundProtection,
} from "../domain/inbound-protection";
import { Group, Row, Segmented, Switch } from "./form";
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
  const filter = value.filter ?? noFilter;
  const filtering = filter.service !== "none" && filter.mode !== "off";
  const setFilter = (patch: Partial<FilterSettings>) => {
    onChange({ ...value, filter: { ...filter, ...patch } });
  };
  const malware = value.malware ?? noMalwareScan;
  const setMalware = (patch: Partial<MalwareSettings>) => {
    onChange({ ...value, malware: { ...malware, ...patch } });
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
    <>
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
        {kind !== "smtp" &&
          ((auth.source === "aidesk" && auth.spf !== "off") || filtering) &&
          list("receivedBy", t("protectionListHint_receivedBy"))}
        {auth.arc !== "off" && list("trustedForwarders", t("protectionListHint_trustedForwarders"))}
      </Group>
      <Group title={t("filterTitle")} note={t("filterNote")}>
        <Row label={t("filter_service")}>
          {() => (
            <Segmented
              label={t("filter_service")}
              value={filter.service}
              options={(["none", ...filterServices] as const).map((service) => ({
                value: service,
                label: t(`filterService_${service}`),
              }))}
              onChange={(service) => {
                setFilter({
                  service,
                  // Choosing a service means using it; recording first is a choice of its own.
                  mode:
                    service === "none" ? "off" : filter.mode === "off" ? "enforce" : filter.mode,
                });
              }}
            />
          )}
        </Row>
        {filter.service !== "none" && (
          <>
            <Row label={t("filter_mode")} hint={t("filterModeHint")}>
              {() => (
                <Segmented<CheckMode>
                  label={t("filter_mode")}
                  value={filter.mode}
                  options={checkModes.map((mode) => ({
                    value: mode,
                    label: t(`protectionMode_${mode}`),
                  }))}
                  onChange={(mode) => {
                    setFilter({ mode });
                  }}
                />
              )}
            </Row>
            <Row
              label={t("filter_level")}
              hint={t("filterLevelHint", filterThresholds[filter.level])}
            >
              {() => (
                <Segmented
                  label={t("filter_level")}
                  value={filter.level}
                  options={filterLevels.map((level) => ({
                    value: level,
                    label: t(`filterLevel_${level}`),
                  }))}
                  onChange={(level) => {
                    setFilter({ level });
                  }}
                />
              )}
            </Row>
            <Switch
              label={t("filter_learn")}
              hint={t("filterLearnHint")}
              checked={filter.learn}
              onChange={(learn) => {
                setFilter({ learn });
              }}
            />
          </>
        )}
      </Group>
      <Group title={t("malwareTitle")} note={t("malwareNote")}>
        <Switch
          label={t("malware_scan")}
          hint={t("malwareScanHint")}
          checked={malware.scan === "on"}
          onChange={(on) => {
            setMalware({ scan: on ? "on" : "off" });
          }}
        />
        {malware.scan === "on" && (
          <>
            <Row label={t("malware_infected")} hint={t("malwareInfectedHint")}>
              {() => (
                <Segmented<MalwareSettings["infected"]>
                  label={t("malware_infected")}
                  value={malware.infected}
                  options={(["strip", "junk"] as const).map((option) => ({
                    value: option,
                    label: t(`malwareInfected_${option}`),
                  }))}
                  onChange={(infected) => {
                    setMalware({ infected });
                  }}
                />
              )}
            </Row>
            <Row label={t("malware_encrypted")} hint={t("malwareEncryptedHint")}>
              {() => (
                <Segmented<MalwareSettings["encrypted"]>
                  label={t("malware_encrypted")}
                  value={malware.encrypted}
                  options={(["allow", "suspect", "strip"] as const).map((option) => ({
                    value: option,
                    label: t(`malwareEncrypted_${option}`),
                  }))}
                  onChange={(encrypted) => {
                    setMalware({ encrypted });
                  }}
                />
              )}
            </Row>
          </>
        )}
      </Group>
    </>
  );
}
