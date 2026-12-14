"use client";
import { Wordmark } from "./wordmark";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Bot,
  UserRoundMinus,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bell,
  BellRing,
  Check,
  ChevronDown,
  Clock3,
  Inbox,
  Layers3,
  LayoutDashboard,
  LogOut,
  Monitor,
  Moon,
  PanelTopClose,
  PanelTopOpen,
  Search,
  Settings as SettingsIcon,
  FileText,
  ShieldAlert,
  Sun,
  Trash2,
} from "lucide-react";
import { z } from "zod";
import { MessageActions } from "./message-actions";
import { PortalLink } from "./portal-link";
import { Reminder } from "./reminder";
import {
  listOrders,
  ticketSchema,
  type InboxPage,
  type InboxQuery,
  type ListOrder,
} from "../domain/inbox";
import { readDeskQueue, useDeskQueue } from "./use-desk-queue";
import { OperatorAttention, TicketBadge } from "./operator-attention";
import { operatorAttention } from "../domain/operator-attention";
import type { DeskQueueItem } from "../domain/desk-queue";
import { fetchPage, useInbox } from "./use-inbox";
import { calendarOf } from "../domain/business-hours";
import { responseState } from "../domain/response-clock";
import type { Locale } from "../domain/locale";
import {
  pathWithSearch,
  ticketIdFromPath,
  ticketUrl,
  settingsFromPath,
  settingsPath,
} from "../domain/navigation";
import { actions, type Grant } from "../domain/permissions";
import { latestIncomingLanguage } from "../domain/translation";
import { Assignment } from "./assignment";
import { Issues } from "./issues";
import { Knowledge } from "./knowledge";
import { aiWorkStates, stopLevels } from "../domain/agent-work";
import { areaOf, fromLocation, Settings } from "./settings";
import { requestSettingsLeave } from "./settings-shell";
import { Notifications } from "./notifications";
import { AssignmentFilter } from "./assignment-filter";
import { ProjectFilter } from "./project-filter";
import { SavedViews } from "./saved-views";
import type { SavedView } from "../domain/views";
import { useCompositionDrafts } from "./use-composition-drafts";
import { useWorkspaceTicketDraft } from "./use-workspace-ticket-draft";
import { readPreference, writePreference } from "./ticket-draft";
import { trashEntry } from "../domain/trash";
import { notificationPage } from "../domain/notifications";
import { Junk } from "./junk";
import { checkFailures, checkMethods, checkReasons } from "./check-reasons";
import { Trash } from "./trash";
import { Tags } from "./tags";
import { formatMailbox, TicketComposer } from "./ticket-composer";
import { NewOutboundMail } from "./new-outbound-mail";
import { TicketQuickActions } from "./ticket-quick-actions";
import { EraseTicket } from "./erase-ticket";
import { EraseMessage } from "./erase-message";
import { textOn } from "../domain/branding";
import { tagStyle } from "../domain/tags";
import { priorityKey, Triage } from "./triage";
import { priorities, priorityOf, type Priority } from "../domain/triage";
import { useZone } from "./time-zone";
import { DeskDrafts } from "./desk-drafts";
import { DeskNavigation, DeskNavigationToggle, useDeskNavigation } from "./desk-navigation";
import { PaneToggle, moveRowFocus, PaneResizer, usePaneLayout } from "./pane-layout";
import { WorkHealthPanel } from "./work-health";
import { SelectableBadges } from "./selectable-badges";
const messageSchema = z.object({
  id: z.uuid(),
  authorName: z.string(),
  authorType: z.string(),
  internal: z.boolean(),
  markdown: z.string(),
  html: z.string(),
  links: z.array(
    z.object({
      text: z.string(),
      url: z.string(),
      host: z.string().nullable(),
      misleading: z.boolean(),
    }),
  ),
  deliveryState: z.string(),
  deliveryError: z.string().nullable(),
  hasOriginal: z.boolean(),
  language: z.string(),
  extractionUncertain: z.boolean(),
  extraction: z.enum(["parser", "ai"]),
  extractionFailure: z.string().nullable(),
  parserMarkdown: z.string().nullable(),
  junkCheck: z.enum(["clean", "uncertain", "failed"]).nullable(),
  // Older servers do not send the checks; they count as none.
  checks: z
    .object({
      verdict: z.string(),
      reasons: z.array(z.string()),
      failed: z.boolean(),
      results: z.array(
        z.object({
          source: z.string(),
          verdict: z.string(),
          result: z.string().nullable(),
          by: z.string().nullable(),
          failure: z.string().nullable(),
          score: z.number().nullable().optional(),
          symbols: z.array(z.string()).optional(),
        }),
      ),
    })
    .nullable()
    .optional(),
  attachments: z.array(
    z.object({
      id: z.uuid(),
      filename: z.string(),
      size: z.number(),
      refusal: z.string().nullable(),
    }),
  ),
  createdAt: z.string(),
});
// Why a reply needs checking. Codes without their own text keep the general
// one; each text says whether the mail was sent.
const assistWaits: Record<string, "assistRateLimitedWait" | "assistQuotaWait"> = {
  assistRateLimited: "assistRateLimitedWait",
  assistQuota: "assistQuotaWait",
};
function waitText(seconds: number, locale: string): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  if (seconds < 3600) return format.format(Math.max(1, Math.ceil(seconds / 60)), "minute");
  if (seconds < 2 * 86_400) return format.format(Math.ceil(seconds / 3600), "hour");
  return format.format(Math.ceil(seconds / 86_400), "day");
}
const deliveryErrors: Record<string, string> = {
  recipient_suppressed: "deliveryRecipientSuppressed",
  suppression_check_failed: "deliverySuppressionCheckFailed",
  transport_rejected: "deliveryRejected",
  recipient_not_accepted: "deliveryRejected",
  transport_acceptance_unknown: "deliveryUnknown",
  expired_dispatch_lease: "deliveryUnknown",
  bounced: "deliveryBounced",
  stale_or_paused_dispatch: "deliveryStale",
  dispatch_grant_revoked: "deliveryNotAllowed",
  acknowledgement_not_enabled: "deliveryNotAllowed",
  autonomous_dispatch_not_enabled: "deliveryNotAllowed",
  outbound_not_ready: "deliveryConnection",
  development_connection_not_allowed: "deliveryConnection",
  smtp_tls_required: "deliveryConnection",
};
// Bytes below 1 KB, otherwise kB or MB with at most one decimal.
function formatSize(size: number, locale: string): string {
  const [value, unit] =
    size < 1024
      ? [size, "byte"]
      : size < 1_048_576
        ? [size / 1024, "kilobyte"]
        : [size / 1_048_576, "megabyte"];
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(value);
}
// What the checks of the inbound connection found about a customer's mail: a line when they marked
// it, recorded a failure or could not run, and the result of every check on request.
function SenderChecks({
  checks,
}: {
  checks: NonNullable<z.infer<typeof messageSchema>["checks"]>;
}) {
  const t = useTranslations();
  const reasons = checks.reasons
    .map((code) => {
      const key = checkReasons[code];
      return key ? t(key) : code;
    })
    .join("; ");
  const marked = ["suspect", "spam", "reject"].includes(checks.verdict);
  const failureText = (code: string) => {
    const key = checkFailures[code];
    return key ? t(key) : code;
  };
  return (
    <>
      {marked && <small className="attention">{t("checksMarked", { reasons })}</small>}
      {!marked && reasons && <small className="muted">{t("checksRecorded", { reasons })}</small>}
      {checks.failed && <small className="attention">{t("checksFailed")}</small>}
      <details>
        <summary className="muted">{t("checksDetails")}</summary>
        <ul className="check-results">
          {checks.results.map((entry) => (
            <li key={entry.source}>
              {entry.failure
                ? t("checksResultFailed", {
                    method: checkMethods[entry.source] ?? entry.source,
                    failure: failureText(entry.failure),
                  })
                : typeof entry.score === "number"
                  ? t("checksScore", {
                      method: checkMethods[entry.source] ?? entry.source,
                      score: entry.score.toFixed(1),
                      rules: (entry.symbols ?? []).join(", ") || "–",
                    })
                  : t("checksResult", {
                      method: checkMethods[entry.source] ?? entry.source,
                      result: entry.result ?? "none",
                      by: entry.by ?? "PostAIngang",
                    })}
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}
const refusals: Record<string, string> = {
  attachment_type_blocked: "attachmentTypeBlocked",
  attachment_too_large: "attachmentTooLarge",
  attachment_count_exceeded: "attachmentCountExceeded",
  encrypted: "attachmentEncrypted",
  scan_pending: "attachmentScanPending",
};
// A file that the malware scan refused names the signature after `malware:`.
const malwarePrefix = "malware:";
const addressSchema = z.object({ name: z.string(), address: z.string() });
const conversationSchema = z.object({
  ticket: ticketSchema,
  assignee: z
    .object({
      kind: z.enum(["user", "agent"]),
      id: z.string(),
      name: z.string(),
      managed: z.boolean(),
    })
    .nullable(),
  aiWork: z
    .object({
      state: z.enum(aiWorkStates),
      reason: z.string().nullable(),
      stoppedBy: z.enum(stopLevels).nullable(),
    })
    .nullable(),
  messages: z.array(messageSchema),
  actions: z.array(z.enum(actions)),
  sender: addressSchema.nullable(),
  recipients: z.array(addressSchema),
});
type Ticket = z.infer<typeof ticketSchema>;
interface Project {
  assignmentOptions?: {
    users: { id: string; name: string }[];
    agents: { id: string; name: string }[];
  };
  id: string;
  name: string;
  slug: string;
  shortLabel?: string;
  draftThresholdHours?: number;
  color: string;
  defaultLanguage: string;
  // After how many hours without an answer a ticket of the project is overdue.
  overdueHours: number;
  // The business hours of the response clock, in the form of the configuration.
  clock: Record<string, unknown>;
  // The limits of the clock for each priority, and the categories that a ticket of the project can have.
  limits: Record<string, { warnHours: number; overdueHours: number }>;
  categories: string[];
  // The colours that the project gave to tags.
  tagColors: Record<string, string>;
}
interface Overview {
  projects: {
    projectId: string;
    total: number;
    overdue: number;
    unassigned: number;
    remindersDue: number;
    waiting: number;
  }[];
  oldest: (Ticket & { attention: z.infer<typeof operatorAttention> | null })[];
}
interface Props {
  workspaceEnabled: boolean;
  projects: Project[];
  settingsProjects: { id: string; name: string }[];
  viewerGrants: readonly Grant[];
  outboundProjects: { id: string; name: string; from: string }[];
  draftProjects: { id: string; name: string }[];
  overview: Overview;
  operator: { id: string; name: string; owner: boolean };
  initialTicketId: string | null;
  initialLocale: Locale;
  serverTime: number;
  // The number of unread notifications when the page was made; the desk asks again every minute.
  initialUnread: number;
  // The saved views of the operator; the one that is the start is applied when the desk opens without a ticket.
  initialViews: SavedView[];
  // The topic and the project of the settings, when the address opened them.
  initialSettings: { topic: string | null; project: string | null } | null;
  // Whether the person has settings of the workspace or of a project; the account is theirs in any case.
  settingsAvailable: boolean;
  closableProjectIds: string[];
  erasableProjectIds: string[];
}
type Theme = "system" | "light" | "dark";
const themes: { value: Theme; icon: typeof Sun; label: string }[] = [
  { value: "system", icon: Monitor, label: "themeSystem" },
  { value: "light", icon: Sun, label: "themeLight" },
  { value: "dark", icon: Moon, label: "themeDark" },
];
function applyTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}
type View =
  | InboxQuery["view"]
  | "draftFolder"
  | "overview"
  | "notifications"
  | "junk"
  | "trash"
  | "settings"
  // The account of the person (profile, notifications, sign-in): behind their entry at the bottom of the menu.
  | "account";

const roomyConversation = "(min-width: 901px) and (min-height: 1101px)";
function watchConversationSize(change: () => void) {
  const size = window.matchMedia(roomyConversation);
  size.addEventListener("change", change);
  return () => {
    size.removeEventListener("change", change);
  };
}

function hasTicketList(view: View): view is InboxQuery["view"] {
  return (
    view !== "draftFolder" &&
    view !== "overview" &&
    view !== "notifications" &&
    view !== "junk" &&
    view !== "trash" &&
    view !== "settings" &&
    view !== "account"
  );
}

export function Desk({
  workspaceEnabled,
  projects,
  settingsProjects,
  viewerGrants,
  outboundProjects,
  draftProjects,
  overview,
  operator,
  initialTicketId,
  initialLocale,
  serverTime,
  initialUnread,
  initialViews,
  initialSettings,
  settingsAvailable,
  closableProjectIds,
  erasableProjectIds,
}: Props) {
  const t = useTranslations();
  const zone = useZone();
  const router = useRouter();
  const [, transition] = useTransition();
  // The view that the desk opens with, unless it was opened for a ticket; a view with no readable project is left out.
  const start = initialTicketId
    ? undefined
    : initialViews.find((entry) => entry.start && !entry.restricted);
  const [views, setViews] = useState(initialViews);
  // The settings view for an address: the account topics are the account, and a person without settings of the
  // workspace is shown their account for any other topic.
  const settingsViewOf = (topic: string | null): View =>
    topic === "work"
      ? "overview"
      : areaOf(topic) === "account" || !settingsAvailable
        ? "account"
        : "settings";
  const [view, setView] = useState<View>(
    initialTicketId
      ? "inbox"
      : initialSettings
        ? settingsViewOf(initialSettings.topic)
        : (start?.list ?? (workspaceEnabled && projects.length > 0 ? "inbox" : "overview")),
  );
  const viewRef = useRef(view);
  viewRef.current = view;
  // The topic and the project that the next opening of the settings starts with: those of the address, until the
  // person has opened another view or followed the browser's back and forward buttons.
  const [entry, setEntry] = useState(initialSettings);
  const settingsAddress = useRef(
    initialSettings
      ? settingsPath(initialSettings.topic ?? "", initialSettings.project)
      : settingsPath(""),
  );
  useEffect(() => {
    const updateAddress = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const address =
        typeof detail === "object" && detail !== null && "address" in detail
          ? detail.address
          : undefined;
      if (typeof address === "string") settingsAddress.current = address;
    };
    window.addEventListener("aidesk:settings-location", updateAddress);
    return () => {
      window.removeEventListener("aidesk:settings-location", updateAddress);
    };
  }, []);
  function navigateDesk(next: View): boolean {
    const current = viewRef.current;
    if (
      current !== next &&
      (current === "settings" || current === "account") &&
      !requestSettingsLeave({ from: current, to: next })
    )
      return false;
    setView(next);
    return true;
  }
  const [unreadNotifications, setUnreadNotifications] = useState(initialUnread);
  const folderNavigation = useDeskNavigation();
  // On a narrow screen the details of a ticket (assignee, tags, reminder, link) are closed until asked for.
  const [inspectorPreference, setInspector] = useState<boolean | null>(null);
  const roomy = useSyncExternalStore(
    watchConversationSize,
    () => window.matchMedia(roomyConversation).matches,
    () => false,
  );
  const inspector = inspectorPreference ?? roomy;
  const [collapsedThread, setCollapsedThread] = useState<string | null>(null);
  const pane = usePaneLayout();
  const listView = hasTicketList(view);
  const canViewWorkHealth = viewerGrants.some(
    (grant) =>
      grant.actions.includes("project.manage") &&
      settingsProjects.some((project) => project.id === grant.projectId),
  );
  const showTicketPane = listView || view === "draftFolder";
  const keepsTicketAddress = showTicketPane || view === "junk" || view === "trash";
  const directTicket = useRef(initialTicketId);
  // The settings and the account have their own address (see settings.tsx).
  useEffect(() => {
    const search = new URLSearchParams(window.location.search);
    const named = settingsFromPath(window.location.pathname)?.named ?? null;
    const wanted = view === "account" ? "account" : view === "settings" ? "workspace" : null;
    const here = named === null ? null : areaOf(named === "" ? null : named);
    if (!keepsTicketAddress && ticketIdFromPath(window.location.pathname)) {
      setSelected(null);
      const destination =
        wanted === null
          ? pathWithSearch("/", search)
          : settingsPath(wanted === "account" ? "account" : "");
      window.history.pushState(null, "", destination);
      return;
    }
    if (wanted !== null && here !== wanted) {
      const destination = settingsPath(wanted === "account" ? "account" : "");
      window.history.replaceState(null, "", destination);
      settingsAddress.current = destination;
    }
    if (wanted === null && here !== null) {
      const location = window.location;
      const ticketId = ticketIdFromPath(location.pathname);
      const destination = ticketId ? ticketUrl(ticketId, search) : pathWithSearch("/", search);
      window.history.replaceState(null, "", destination);
    }
  }, [view, keepsTicketAddress]);
  // Follow browser history for both tickets and settings.
  const settingsView = useRef(settingsViewOf);
  settingsView.current = settingsViewOf;
  useEffect(() => {
    const follow = () => {
      const ticketId = ticketIdFromPath(window.location.pathname);
      const named = settingsFromPath(window.location.pathname)?.named ?? null;
      const current = viewRef.current;
      const next = ticketId
        ? "inbox"
        : named === null
          ? current === "settings" || current === "account"
            ? "inbox"
            : current
          : settingsView.current(named === "" ? null : named);
      if (
        (current === "settings" || current === "account") &&
        current !== next &&
        !requestSettingsLeave({ from: current, to: next })
      ) {
        window.history.pushState(null, "", settingsAddress.current);
        return;
      }
      directTicket.current = ticketId;
      setSelected(ticketId);
      if (ticketId) {
        setView("inbox");
        return;
      }
      if (named === null) {
        setView((previous) =>
          previous === "account" || previous === "settings" ? "inbox" : previous,
        );
        return;
      }
      // The area comes from the address as it is: the list of the account is `account`, which is no topic.
      setEntry(fromLocation());
      settingsAddress.current = `${window.location.pathname}${window.location.search}`;
      setView(next);
    };
    window.addEventListener("popstate", follow);
    return () => {
      window.removeEventListener("popstate", follow);
    };
  }, []);
  // The number of unread notifications comes with the page and is asked for again every minute; the list asks again
  // when it opens. Nothing is asked for while the page loads, because a request that a navigation cuts off is reported
  // as an error by WebKit.
  useEffect(() => {
    const run = { current: true };
    const ask = () =>
      void fetch("/api/v1/me/notifications?limit=1")
        .then(async (response) => {
          const parsed = response.ok ? notificationPage.safeParse(await response.json()) : null;
          if (parsed?.success && run.current) setUnreadNotifications(parsed.data.unread);
        })
        .catch(() => null);
    const timer = window.setInterval(ask, 60_000);
    return () => {
      run.current = false;
      window.clearInterval(timer);
    };
  }, []);
  const [filters, setFilters] = useState<string[]>(start?.projects ?? []);
  const [search, setSearch] = useState("");
  const [tagFilter, setTagFilter] = useState<string | null>(start?.tag ?? null);
  const [priorityFilter, setPriorityFilter] = useState<Priority | "">(start?.priority ?? "");
  const [categoryFilter, setCategoryFilter] = useState(start?.category ?? "");
  // Waiting longest first, or the newest arrival first.
  const [order, setOrder] = useState<ListOrder>("urgent");
  const [selected, setSelected] = useState(initialTicketId);
  const [openDraft, setOpenDraft] = useState<{ id: string; stamp: number } | null>(null);
  const autoOpened = useRef(
    Boolean(initialTicketId ?? initialSettings ?? (start && start.list !== "inbox")),
  );
  const [queueError, setQueueError] = useState(false);
  const [advancing, setAdvancing] = useState(false);
  const [selectedAttention, setSelectedAttention] = useState<{
    id: string;
    value: z.infer<typeof operatorAttention> | null;
  }>();
  const [conversation, setConversation] = useState<z.infer<typeof conversationSchema> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // How long the provider asked to wait, for the message of the key that came with it.
  const [errorWait, setErrorWait] = useState<{ key: string; seconds: number } | null>(null);
  const drafts = useCompositionDrafts(operator.id, workspaceEnabled);
  const composer = useWorkspaceTicketDraft(
    operator.id,
    selected,
    conversation?.ticket ?? null,
    drafts,
  );
  const [ticketRetry, retryTicket] = useState(0);
  const classifiedDestination = useRef<{ id: string; folder: View } | null>(null);
  const [theme, setTheme] = useState<Theme>("system");
  const [now, setNow] = useState(serverTime);
  const messageList = useRef<HTMLDivElement>(null);
  const conversationPane = useRef<HTMLElement>(null);
  const scrolledTicket = useRef<string | null>(null);
  const followsMessages = useRef(false);
  const currentTicket = useRef(selected);
  currentTicket.current = selected;
  useEffect(() => {
    document.documentElement.lang = initialLocale;
  }, [initialLocale]);
  useEffect(() => {
    const stored = readPreference("aidesk:theme");
    const mode = stored === "light" || stored === "dark" ? stored : "system";
    setTheme(mode);
    applyTheme(mode);
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 60_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (!selected) {
      setConversation(null);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setConversation(null);
    void fetch(`/api/v1/tickets/${selected}`, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404 && directTicket.current === selected) {
          const trash = await fetch("/api/v1/trash", { signal: controller.signal }).catch(
            () => null,
          );
          const entries = trash?.ok ? z.array(trashEntry).safeParse(await trash.json()) : null;
          if (
            !controller.signal.aborted &&
            entries?.success &&
            entries.data.some((item) => item.id === selected)
          ) {
            classifiedDestination.current = { id: selected, folder: "trash" };
            directTicket.current = null;
            setView("trash");
            setLoading(false);
            return;
          }
        }
        if (response.status === 403 || response.status === 404) {
          if (!controller.signal.aborted) {
            setError("noAccess");
            setLoading(false);
          }
          return;
        }
        if (!response.ok) throw new Error("ticket_unavailable");
        const body: unknown = await response.json();
        if (controller.signal.aborted) return;
        const detail = conversationSchema.parse(body);
        if (directTicket.current === selected) {
          const { junkAt, status, remindAt } = detail.ticket;
          const folder = junkAt
            ? "junk"
            : status === "resolved"
              ? "resolved"
              : remindAt && Date.parse(remindAt) > Date.now()
                ? "reminders"
                : "inbox";
          directTicket.current = null;
          classifiedDestination.current = { id: selected, folder };
          setView(folder);
        }
        setConversation(detail);
        setLoading(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setConversation(null);
          setError("ticketLoadFailed");
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [selected, ticketRetry]);
  const latestMessage = conversation?.messages.at(-1)?.id;
  const incomingLanguage = conversation
    ? latestIncomingLanguage(conversation.messages, conversation.ticket.language)
    : "en";
  const loadedTicket = conversation?.ticket.id;
  useEffect(() => {
    if (!workspaceEnabled || !selected) return;
    const controller = new AbortController();
    void fetch(`/api/desk/attention?ticket=${encodeURIComponent(selected)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const value = operatorAttention.nullable().parse(await response.json());
        if (!controller.signal.aborted) setSelectedAttention({ id: selected, value });
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [workspaceEnabled, selected, now, serverTime]);
  useEffect(() => {
    if (!selected) {
      scrolledTicket.current = null;
      followsMessages.current = false;
      return;
    }
    const list = messageList.current;
    if (!list || loadedTicket !== selected) return;
    if (scrolledTicket.current !== selected) {
      scrolledTicket.current = selected;
      list.scrollTop = 0;
      if (conversationPane.current) conversationPane.current.scrollTop = 0;
      followsMessages.current = false;
    } else if (followsMessages.current) {
      list.scrollTop = list.scrollHeight;
    }
  }, [selected, loadedTicket, latestMessage]);
  // The AI work on a ticket goes on in the worker as well: follow it until it ends.
  const aiWorking =
    conversation?.aiWork?.state === "queued" || conversation?.aiWork?.state === "running";
  useEffect(() => {
    if (!selected || !aiWorking) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      if (attempts > 60) {
        window.clearInterval(timer);
        return;
      }
      void fetch(`/api/v1/tickets/${selected}`)
        .then(async (response) => {
          if (!response.ok) return;
          const next = conversationSchema.parse(await response.json());
          if (currentTicket.current !== selected) return;
          if (next.aiWork?.state === "queued" || next.aiWork?.state === "running") return;
          window.clearInterval(timer);
          setConversation(next);
          transition(() => {
            router.refresh();
          });
        })
        .catch(() => undefined);
    }, 3_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [selected, aiWorking, router]);
  // Delivery happens in the worker. While a reply is queued, refresh the
  // conversation until the transport outcome is recorded, then refresh the
  // server-rendered list so status and response clock follow.
  const queued = conversation?.messages.some((message) => message.deliveryState === "queued");
  useEffect(() => {
    if (!selected || !queued) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      if (attempts > 60) {
        window.clearInterval(timer);
        return;
      }
      void fetch(`/api/v1/tickets/${selected}`)
        .then(async (response) => {
          if (!response.ok) return;
          const next = conversationSchema.parse(await response.json());
          if (currentTicket.current !== selected) return;
          if (next.messages.some((message) => message.deliveryState === "queued")) return;
          window.clearInterval(timer);
          setConversation(next);
          transition(() => {
            router.refresh();
          });
        })
        .catch(() => undefined);
    }, 2_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [selected, queued, router]);
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const [pickedAssignment, setAssignment] = useState("");
  const choices = new Map<string, string>();
  for (const project of projects) {
    if (filters.length && !filters.includes(project.id)) continue;
    for (const person of project.assignmentOptions?.users ?? [])
      if (person.id !== operator.id) choices.set("user:" + person.id, person.name);
    for (const agent of project.assignmentOptions?.agents ?? [])
      choices.set("agent:" + agent.id, agent.name + " · " + project.name);
  }
  const seenNames = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of choices.values()) {
    if (seenNames.has(name)) duplicates.add(name);
    seenNames.add(name);
  }
  for (const [key, name] of choices)
    if (duplicates.has(name)) choices.set(key, name + " · " + key.slice(-5));
  const assignment =
    choices.size && (!pickedAssignment.includes(":") || choices.has(pickedAssignment))
      ? pickedAssignment
      : "";
  function assignmentBadge(ticket: Ticket) {
    if (!choices.size) return null;
    const person = ticket.assigneeUserId;
    const agent = ticket.assigneeAgentId;
    const name =
      person === operator.id
        ? operator.name
        : choices.get(agent ? "agent:" + agent : "user:" + (person ?? ""));
    const words = name?.split(" · ")[0]?.trim().split(/\s+/) ?? [];
    const initials = [words[0], words.length > 1 ? words.at(-1) : undefined]
      .map((word) => word?.[0])
      .join("")
      .toUpperCase();
    const label = name
      ? t(agent ? "assignedToAgent" : "assignedTo", { name })
      : agent
        ? t("assignedAgents")
        : person
          ? t("assignedOthers")
          : t("assigneeNone");
    return (
      <span className="assignment-avatar" role="img" aria-label={label} title={label}>
        {agent ? (
          <Bot size={15} aria-hidden />
        ) : person ? (
          initials || "•"
        ) : (
          <UserRoundMinus size={15} aria-hidden />
        )}
      </span>
    );
  }
  const searching = search.trim().length >= 2;
  const plainQueue =
    workspaceEnabled &&
    view === "inbox" &&
    !search.trim() &&
    !tagFilter &&
    !priorityFilter &&
    !categoryFilter;
  const inbox = useInbox(
    listView ? view : null,
    filters,
    tagFilter,
    priorityFilter,
    categoryFilter,
    search,
    serverTime,
    order,
    assignment,
  );
  const draftStamp = Object.values(drafts.cache.remote)
    .map((draft) => (draft ? `${draft.id}:${String(draft.version)}` : ""))
    .join(",");
  const queue = useDeskQueue(
    workspaceEnabled && listView,
    filters,
    `${String(serverTime)}:${String(now)}:${draftStamp}`,
    order,
    assignment,
  );
  const attention = new Map(
    (queue.page?.items ?? []).flatMap((item) =>
      item.ticketId ? [[item.ticketId, item] as const] : [],
    ),
  );
  const queueItems = queue.page?.items ?? [];
  const inboxRows = inbox.page?.rows ?? [];
  const displayed = plainQueue
    ? queueItems
    : inboxRows.map((ticket) => ({ ticket, draftId: null }));
  const visible = displayed.flatMap((item) => (item.ticket ? [item.ticket] : []));
  const visibleDrafts = plainQueue ? queueItems.filter((item) => !item.ticketId) : [];
  const localFirstEmails =
    plainQueue && !assignment
      ? Object.entries(drafts.cache.pending).flatMap(([id, pending]) => {
          if (
            pending?.write.kind !== "firstEmail" ||
            pending.discarded ||
            visibleDrafts.some((entry) => entry.draftId === id)
          )
            return [];
          const { projectId, subject, recipientName, recipientEmail } = pending.write;
          const project = draftProjects.find((entry) => entry.id === projectId);
          if (!project || (filters.length > 0 && !filters.includes(projectId))) return [];
          return [
            { id, project: projectById.get(projectId), subject, recipientName, recipientEmail },
          ];
        })
      : [];
  const listHasEntries =
    visible.length > 0 || visibleDrafts.length > 0 || localFirstEmails.length > 0;
  const list = plainQueue ? queue : inbox;
  const pager = list;
  const hasMore = plainQueue ? Boolean(queue.page?.next) : Boolean(inbox.page?.cursor);

  useEffect(() => {
    if (!plainQueue || !queue.page || autoOpened.current || selected) return;
    autoOpened.current = true;
    const first = queue.page.items[0];
    if (first?.ticketId) {
      setSelected(first.ticketId);
    } else if (first?.draftId) {
      setOpenDraft({ id: first.draftId, stamp: Date.now() });
    }
  }, [plainQueue, queue.page, selected]);
  const overdue = (ticket: Ticket) =>
    ticket.pendingSince !== null &&
    responseState(
      { receivedAt: new Date(ticket.pendingSince), answeredAt: null },
      new Date(now),
      undefined,
      projectById.get(ticket.projectId)?.limits[priorityOf(ticket.priority)]?.overdueHours ??
        projectById.get(ticket.projectId)?.overdueHours,
      calendarOf(projectById.get(ticket.projectId)?.clock ?? {}),
    ) === "overdue";
  // The list reloads with server mutations. A null in the refreshed row clears the old value.
  const tagCounts = inbox.facets?.tags ?? [];
  const categoryChoices = [
    ...new Set([
      ...projects
        .filter((project) => !filters.length || filters.includes(project.id))
        .flatMap((project) => project.categories),
      ...(inbox.facets?.categories ?? []),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  // Numbers over every ticket of the chosen projects, counted by the server,
  // and the oldest unanswered ones of those projects.
  const chosen = overview.projects.filter(
    (entry) => !filters.length || filters.includes(entry.projectId),
  );
  const sum = (key: "total" | "overdue" | "unassigned" | "remindersDue" | "waiting") =>
    chosen.reduce((total, entry) => total + entry[key], 0);
  const oldest = overview.oldest
    .filter((ticket) => !filters.length || filters.includes(ticket.projectId))
    .sort(
      (a, b) => new Date(a.pendingSince ?? 0).getTime() - new Date(b.pendingSince ?? 0).getTime(),
    )
    .slice(0, 8);
  const reminderDue = (ticket: Ticket) =>
    ticket.remindAt !== null && new Date(ticket.remindAt).getTime() <= now;
  function age(ticket: Ticket): string {
    if (!ticket.pendingSince) return t(ticket.status);
    const minutes = Math.max(
      0,
      Math.floor((now - new Date(ticket.pendingSince).getTime()) / 60_000),
    );
    return minutes < 60
      ? t("minutes", { count: minutes })
      : minutes < 1440
        ? t("hours", { count: Math.floor(minutes / 60) })
        : t("days", { count: Math.floor(minutes / 1440) });
  }
  function refreshTicket(ticketId = currentTicket.current) {
    if (ticketId && currentTicket.current === ticketId) {
      void fetch(`/api/v1/tickets/${ticketId}`)
        .then(async (response) => {
          if (!response.ok) return;
          const next = conversationSchema.parse(await response.json());
          if (currentTicket.current === ticketId) setConversation(next);
        })
        .catch(() => undefined);
    }
    transition(() => {
      router.refresh();
    });
  }
  function openMetric(next: View) {
    setTagFilter(null);
    setPriorityFilter("");
    setCategoryFilter("");
    setSearch("");
    setView(next);
  }
  function select(ticketId: string, linked = false) {
    directTicket.current = linked ? ticketId : null;
    classifiedDestination.current = null;
    autoOpened.current = true;
    pane.revealConversation();
    setSelected(ticketId);
    if (!showTicketPane || linked) setView("inbox");
    const destination = ticketUrl(ticketId, window.location.search);
    if (destination !== window.location.pathname + window.location.search)
      window.history.pushState(null, "", destination);
  }
  function clearTicket(push = false) {
    directTicket.current = null;
    classifiedDestination.current = null;
    setSelected(null);
    const destination = pathWithSearch("/", window.location.search);
    if (push) window.history.pushState(null, "", destination);
    else window.history.replaceState(null, "", destination);
  }
  function ticketRemoved(ticketId: string) {
    if (currentTicket.current === ticketId) clearTicket();
    refreshTicket(null);
    requestAnimationFrame(() => {
      document.getElementById("ticket-list")?.focus({ preventScroll: true });
    });
  }
  function selectWork(item: DeskQueueItem) {
    setView("inbox");
    if (item.ticketId) select(item.ticketId);
    else if (item.draftId) setOpenDraft({ id: item.draftId, stamp: Date.now() });
  }
  async function nextWork(excluding: string | null) {
    if (advancing) return;
    setAdvancing(true);
    setQueueError(false);
    try {
      if (listView && !plainQueue) {
        let cursor: InboxPage["cursor"] = null;
        const controller = new AbortController();
        do {
          const page = await fetchPage(inbox.query, controller.signal, cursor);
          const next = page.rows.find((row) => row.id !== excluding);
          if (next) {
            select(next.id);
            return;
          }
          cursor = page.cursor;
        } while (cursor);
        clearTicket();
        return;
      }
      let cursor: string | undefined;
      do {
        const page = await readDeskQueue(queue.query, cursor);
        const item = page.items.find((candidate) => !excluding || candidate.ticketId !== excluding);
        if (item) {
          selectWork(item);
          return;
        }
        cursor = page.next ?? undefined;
      } while (cursor);
      setSelected(null);
      window.history.replaceState(null, "", "/");
    } catch {
      setQueueError(true);
    } finally {
      setAdvancing(false);
    }
  }
  async function moveToJunk(): Promise<void> {
    if (!selected) return;
    setError(null);
    const response = await fetch(`/api/v1/tickets/${selected}/junk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => null);
    if (!response?.ok) {
      setError("error");
      return;
    }
    clearTicket();
    transition(() => {
      router.refresh();
    });
  }
  // A person sends or discards the draft an agent wrote under the review policy.
  async function draftAction(messageId: string, action: "send" | "discard"): Promise<void> {
    setError(null);
    const response = await fetch(`/api/v1/messages/${messageId}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => null);
    if (!response?.ok) setError(response?.status === 409 ? "draftStale" : "error");
    if (selected) {
      const next = await fetch(`/api/v1/tickets/${selected}`).catch(() => null);
      if (next?.ok) setConversation(conversationSchema.parse(await next.json()));
    }
    transition(() => {
      router.refresh();
    });
  }
  const folderItems: { view: View; icon: typeof Inbox }[] = [
    { view: "inbox", icon: Inbox },
    { view: "reminders", icon: Clock3 },
    ...(workspaceEnabled ? [{ view: "draftFolder" as const, icon: FileText }] : []),
    { view: "resolved", icon: Check },
    { view: "junk", icon: ShieldAlert },
    { view: "trash", icon: Trash2 },
    { view: "overview", icon: LayoutDashboard },
    ...(settingsAvailable ? [{ view: "settings" as const, icon: SettingsIcon }] : []),
  ];
  const inboxScope = view === "inbox" || view === "overdue" || view === "waiting";
  const activeFolder =
    inboxScope || view === "unassigned" ? "inbox" : view === "remindersDue" ? "reminders" : view;
  function chooseFolder(next: View) {
    if (!navigateDesk(next)) return;
    if (activeFolder !== next || view !== next) {
      autoOpened.current = true;
      if (selected) clearTicket(true);
      setSearch("");
      setTagFilter(null);
      setPriorityFilter("");
      setCategoryFilter("");
    }
    folderNavigation.close();
    setEntry(null);
  }
  const backToList = (
    <button
      type="button"
      className="icon-button mobile-back"
      aria-label={t("back")}
      onClick={() => {
        clearTicket(true);
      }}
    >
      <ArrowLeft size={18} />
    </button>
  );
  return (
    <>
      <div className="desk-shell">
        <DeskNavigation navigation={folderNavigation}>
          <a className="brand" href="/">
            <span className="brand-mark">
              <Layers3 size={20} />
            </span>
            <Wordmark />
          </a>
          <nav aria-label={t("folders")}>
            {folderItems.map(({ view: destination, icon: Icon }) => (
              <button
                key={destination}
                type="button"
                aria-current={activeFolder === destination ? "page" : undefined}
                className={`nav-item${activeFolder === destination ? " active" : ""}${
                  destination === "junk" || destination === "overview" ? " nav-section-start" : ""
                }`}
                onClick={() => {
                  chooseFolder(destination);
                }}
              >
                <Icon size={18} aria-hidden />
                {t(destination)}
              </button>
            ))}
          </nav>
          <div className="sidebar-bottom">
            <div className="theme-switch" role="group" aria-label={t("theme")}>
              {themes.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-label={t(option.label)}
                  title={t(option.label)}
                  aria-pressed={theme === option.value}
                  onClick={() => {
                    setTheme(option.value);
                    applyTheme(option.value);
                    writePreference(
                      "aidesk:theme",
                      option.value === "system" ? null : option.value,
                    );
                  }}
                >
                  <option.icon size={15} />
                </button>
              ))}
            </div>
            <div className="operator">
              <button
                type="button"
                className="operator-link"
                aria-label={t("accountOpen", { name: operator.name })}
                aria-current={view === "account" ? "page" : undefined}
                onClick={() => {
                  if (!navigateDesk("account")) return;
                  folderNavigation.close();
                  setEntry(null);
                }}
              >
                <span
                  className="avatar avatar-initial"
                  aria-hidden="true"
                  data-initial={operator.name.slice(0, 1)}
                />
                <span>{operator.name}</span>
              </button>
              <button
                className="icon-button"
                aria-label={t("signOut")}
                onClick={() => {
                  void fetch("/api/auth/sign-out", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: "{}",
                  }).then((response) => {
                    if (response.ok) window.location.assign("/login");
                  });
                }}
              >
                <LogOut size={16} />
              </button>
            </div>
          </div>
        </DeskNavigation>
        <main className="desk-main">
          <header className={`topbar${showTicketPane && selected ? " reading-ticket" : ""}`}>
            <div className="topbar-title">
              <DeskNavigationToggle navigation={folderNavigation} />
              <h1>{t(view)}</h1>
              {showTicketPane && selected && (
                <div className="pane-toggles">
                  <PaneToggle
                    side="left"
                    collapsed={pane.layout.listCollapsed}
                    label={t(pane.layout.listCollapsed ? "listShow" : "listHide")}
                    controls="ticket-list"
                    onToggle={() => {
                      pane.toggle("list");
                    }}
                  />
                  <PaneToggle
                    side="right"
                    collapsed={pane.layout.conversationCollapsed}
                    label={t(
                      pane.layout.conversationCollapsed ? "conversationShow" : "conversationHide",
                    )}
                    controls="ticket-conversation"
                    onToggle={() => {
                      pane.toggle("conversation");
                    }}
                  />
                </div>
              )}
            </div>
            <div className="topbar-actions">
              <span className="notification-control">
                <button
                  type="button"
                  className="icon-button notifications-toggle"
                  aria-label={
                    unreadNotifications
                      ? t("notificationsUnread", { count: unreadNotifications })
                      : t("notifications")
                  }
                  aria-pressed={view === "notifications"}
                  onClick={() => {
                    chooseFolder(view === "notifications" ? "inbox" : "notifications");
                  }}
                >
                  <Bell size={18} aria-hidden />
                </button>
                {unreadNotifications > 0 && (
                  <span className="nav-count" aria-hidden>
                    {unreadNotifications > 99 ? "99+" : unreadNotifications}
                  </span>
                )}
              </span>
              {workspaceEnabled && inboxScope && (
                <button
                  type="button"
                  className="primary next-ticket"
                  title={t("operatorNextTicket")}
                  aria-label={t("operatorNextTicket")}
                  disabled={advancing}
                  onClick={() => {
                    void nextWork(currentTicket.current);
                  }}
                >
                  <span>{t("operatorNextTicket")}</span>
                  <ArrowRight size={15} aria-hidden />
                </button>
              )}
              {queueError && (
                <p role="alert" className="error">
                  {t("inboxLoadFailed")}
                </p>
              )}
              {(listView || view === "draftFolder" || view === "overview") && (
                <NewOutboundMail
                  projects={outboundProjects}
                  draftProjects={draftProjects}
                  resume={openDraft}
                  drafts={drafts}
                  operatorId={operator.id}
                  onQueued={(ticketId) => {
                    setView("inbox");
                    select(ticketId);
                    transition(() => {
                      router.refresh();
                    });
                  }}
                />
              )}
              {view !== "settings" && view !== "account" && view !== "notifications" && (
                <>
                  <ProjectFilter projects={projects} selected={filters} onChange={setFilters} />
                  {listView && choices.size > 0 && (
                    <AssignmentFilter
                      choices={choices}
                      value={assignment}
                      onChange={(value) => {
                        autoOpened.current = true;
                        setAssignment(value);
                        clearTicket(Boolean(selected));
                      }}
                    />
                  )}
                  {view !== "draftFolder" && (
                    <SavedViews
                      views={views}
                      current={{
                        list: view,
                        projects: filters,
                        tag: tagFilter,
                        priority: priorityFilter,
                        category: categoryFilter,
                      }}
                      onChange={setViews}
                      onApply={(saved) => {
                        setView(saved.list);
                        setFilters(saved.projects);
                        setTagFilter(saved.tag);
                        setPriorityFilter(saved.priority ?? "");
                        setCategoryFilter(saved.category ?? "");
                      }}
                    />
                  )}
                </>
              )}
            </div>
          </header>
          {view === "notifications" ? (
            <Notifications
              locale={initialLocale}
              onOpen={(id) => {
                select(id, true);
              }}
              onUnread={setUnreadNotifications}
            />
          ) : view === "junk" ? (
            <Junk
              projects={projects}
              projectFilter={filters}
              linkedTicket={classifiedDestination.current?.folder === "junk" ? selected : null}
              locale={initialLocale}
              onRestored={(id) => {
                if (id === selected) clearTicket();
                transition(() => {
                  router.refresh();
                });
              }}
            />
          ) : view === "trash" ? (
            <Trash
              projects={projects}
              projectFilter={filters}
              linkedTicket={classifiedDestination.current?.folder === "trash" ? selected : null}
              locale={initialLocale}
              onChanged={(id) => {
                if (id === selected) clearTicket();
                transition(() => {
                  router.refresh();
                });
              }}
            />
          ) : view === "settings" || view === "account" ? (
            <Settings
              key={view}
              area={view === "account" ? "account" : "workspace"}
              viewerId={operator.id}
              owner={operator.owner}
              projects={projects}
              settingsProjects={settingsProjects}
              viewerGrants={viewerGrants}
              locale={initialLocale}
              initialTopic={entry?.topic ?? null}
              initialProject={entry?.project ?? null}
              workspaceEnabled={workspaceEnabled}
            />
          ) : view === "overview" ? (
            <section className="overview">
              {projects.length === 0 && (
                <div className="start-note">
                  <h2>{t("noProjectsTitle")}</h2>
                  <p className="muted">
                    {t(operator.owner ? "noProjectsOwner" : "noProjectsOther")}
                  </p>
                  {operator.owner && (
                    <a className="primary" href={settingsPath("projects")}>
                      {t("noProjectsAction")}
                    </a>
                  )}
                </div>
              )}
              <h2 className="eyebrow">{t("attention")}</h2>
              <div className="metric-grid">
                <button
                  className="metric warning"
                  onClick={() => {
                    openMetric("overdue");
                  }}
                >
                  <Clock3 size={20} />
                  <strong>{sum("overdue")}</strong>
                  <span>{t("overdue")}</span>
                </button>
                <button
                  className="metric"
                  onClick={() => {
                    setAssignment("");
                    openMetric("unassigned");
                  }}
                >
                  <Inbox size={20} />
                  <strong>{sum("unassigned")}</strong>
                  <span>{t("unassigned")}</span>
                </button>
                <button
                  className="metric warning"
                  onClick={() => {
                    openMetric("remindersDue");
                  }}
                >
                  <BellRing size={20} />
                  <strong>{sum("remindersDue")}</strong>
                  <span>{t("remindersDue")}</span>
                </button>
                <button
                  className="metric"
                  onClick={() => {
                    openMetric("waiting");
                  }}
                >
                  <ArrowUpRight size={20} />
                  <strong>{sum("waiting")}</strong>
                  <span>{t("waiting")}</span>
                </button>
              </div>
              <div className="section-heading">
                <h3>{t("waitingSince")}</h3>
                <button
                  className="text-button"
                  onClick={() => {
                    setView("inbox");
                  }}
                >
                  {t("inbox")}
                  <ArrowUpRight size={15} />
                </button>
              </div>
              <div className="overview-tickets">
                {oldest.map((ticket) => (
                  <button
                    key={ticket.id}
                    className="overview-row"
                    onClick={() => {
                      select(ticket.id);
                    }}
                  >
                    <span className="avatar">{ticket.requesterName.slice(0, 1)}</span>
                    <span className="row-subject">
                      <strong>{ticket.subject}</strong>
                      <small>{ticket.requesterName}</small>
                      <TicketBadge
                        project={projectById.get(ticket.projectId)}
                        number={ticket.number}
                      />
                      <OperatorAttention item={ticket.attention ?? undefined} />
                    </span>
                    <span className={`age-badge ${overdue(ticket) ? "urgent" : ""}`}>
                      <Clock3 size={13} />
                      {age(ticket)}
                    </span>
                    <ArrowUpRight size={16} />
                  </button>
                ))}
              </div>
              {canViewWorkHealth && <WorkHealthPanel locale={initialLocale} />}
            </section>
          ) : (
            <div className={`inbox-layout ${selected ? "has-selection" : ""}`}>
              <section
                id="ticket-list"
                className="ticket-list"
                aria-label={t(view === "draftFolder" ? "draftFolder" : "inbox")}
                tabIndex={-1}
                onKeyDown={moveRowFocus}
              >
                {view === "draftFolder" ? (
                  <DeskDrafts
                    drafts={drafts}
                    projects={projects}
                    selectedProjectIds={filters}
                    selectedDraftId={selected ? composer.activeDraft : undefined}
                    onOpenTicketDraft={(draft) => {
                      composer.openDraft(draft.ticketId, draft.kind, draft.id);
                      select(draft.ticketId);
                    }}
                    onOpenFirstEmail={(draft) => {
                      if (selected) clearTicket();
                      setOpenDraft({ id: draft.id, stamp: Date.now() });
                    }}
                  />
                ) : (
                  <>
                    {inboxScope && (
                      <SelectableBadges
                        className="inbox-scopes"
                        label={t("inboxViews")}
                        value={view}
                        onChange={(scope) => {
                          if (selected) clearTicket(true);
                          setView(scope);
                        }}
                        options={[
                          { value: "inbox", label: t("inboxActionable") },
                          { value: "waiting", label: t("waiting") },
                          {
                            value: "overdue",
                            label: t("overdue"),
                            tone: "overdue",
                            ...(!assignment &&
                            !searching &&
                            !priorityFilter &&
                            !categoryFilter &&
                            !tagFilter
                              ? { count: sum("overdue") }
                              : {}),
                          },
                        ]}
                      />
                    )}
                    <label className="search-field">
                      <Search size={16} />
                      <input
                        aria-label={t("search")}
                        placeholder={t("search")}
                        maxLength={100}
                        value={search}
                        onChange={(event) => {
                          setSearch(event.target.value);
                        }}
                      />
                    </label>
                    {tagCounts.length > 0 && (
                      <div className="tag-filter" role="group" aria-label={t("tagFilter")}>
                        <button
                          type="button"
                          className={`tag-chip ${tagFilter === null ? "active" : ""}`}
                          aria-pressed={tagFilter === null}
                          onClick={() => {
                            setTagFilter(null);
                          }}
                        >
                          {t("tagFilterClear")}
                        </button>
                        {tagCounts.map(({ tag, count }) => (
                          <button
                            key={tag}
                            type="button"
                            style={tagStyle(
                              filters.length === 1
                                ? projectById.get(filters[0] ?? "")?.tagColors[tag]
                                : undefined,
                              textOn,
                            )}
                            className={`tag-chip ${tagFilter === tag ? "active" : ""}`}
                            aria-pressed={tagFilter === tag}
                            onClick={() => {
                              setTagFilter(tagFilter === tag ? null : tag);
                            }}
                          >
                            {tag} <span className="muted">{count}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="triage-filter" role="group" aria-label={t("triageFilter")}>
                      <label>
                        {t("sortLabel")}
                        <select
                          value={order}
                          onChange={(event) => {
                            setOrder(event.target.value === "newest" ? "newest" : "urgent");
                          }}
                        >
                          {listOrders.map((entry) => (
                            <option key={entry} value={entry}>
                              {t(
                                entry === "newest"
                                  ? "sortNewest"
                                  : plainQueue
                                    ? "sortQueueUrgency"
                                    : "sortUrgent",
                              )}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {t("priorityLabel")}
                        <select
                          value={priorityFilter}
                          onChange={(event) => {
                            setPriorityFilter(
                              event.target.value === "" ? "" : priorityOf(event.target.value),
                            );
                          }}
                        >
                          <option value="">{t("filterAll")}</option>
                          {priorities.map((entry) => (
                            <option key={entry} value={entry}>
                              {t(priorityKey(entry))}
                            </option>
                          ))}
                        </select>
                      </label>
                      {categoryChoices.length > 0 && (
                        <label>
                          {t("categoryLabel")}
                          <select
                            value={categoryFilter}
                            onChange={(event) => {
                              setCategoryFilter(event.target.value);
                            }}
                          >
                            <option value="">{t("filterAll")}</option>
                            {categoryChoices.map((entry) => (
                              <option key={entry} value={entry}>
                                {entry}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                    {localFirstEmails.map((draft) => (
                      <button
                        key={draft.id}
                        className="ticket-row"
                        type="button"
                        onClick={() => {
                          setOpenDraft({ id: draft.id, stamp: Date.now() });
                        }}
                      >
                        <span className="ticket-row-top">
                          <strong>
                            {draft.recipientName || draft.recipientEmail || t("newOutboundMail")}
                          </strong>
                        </span>
                        <span className="ticket-row-subject">
                          {draft.subject || t("outboundMailTitle")}
                        </span>
                        <span className="ticket-row-meta">
                          <TicketBadge project={draft.project} />
                          {t("operatorDraftWaitingForSync")}
                        </span>
                      </button>
                    ))}
                    {list.state === "loading" ? (
                      <p className="muted" role="status">
                        {t("inboxLoading")}
                      </p>
                    ) : list.state === "error" ? (
                      <div className="empty">
                        <p role="alert">{t("inboxLoadFailed")}</p>
                        <button type="button" className="secondary" onClick={list.retry}>
                          {t("retryLoad")}
                        </button>
                      </div>
                    ) : (
                      <>
                        {listHasEntries && (
                          <div className="list-heading" role={searching ? "status" : undefined}>
                            {searching && !inbox.page?.cursor
                              ? t("filteredSearchResults", { count: visible.length })
                              : t("ticketCount", { count: visible.length + visibleDrafts.length })}
                          </div>
                        )}
                        {displayed.map((entry) => {
                          if (!entry.ticket) {
                            if (!("draftSubject" in entry) || !entry.draftId) return null;
                            const project = projectById.get(entry.projectId);
                            return (
                              <button
                                key={entry.draftId}
                                className="ticket-row"
                                type="button"
                                onClick={() => {
                                  selectWork(entry);
                                }}
                              >
                                <span className="ticket-row-top">
                                  <strong>{entry.draftRecipient ?? t("newOutboundMail")}</strong>
                                </span>
                                <span className="ticket-row-subject">
                                  {entry.draftSubject ?? t("outboundMailTitle")}
                                </span>
                                <OperatorAttention item={entry} />
                                <span className="ticket-row-meta">
                                  <TicketBadge project={project} />
                                </span>
                              </button>
                            );
                          }
                          const ticket = entry.ticket;
                          return (
                            <div className="ticket-list-item" key={ticket.id}>
                              <button
                                type="button"
                                className={`ticket-row ${selected === ticket.id ? "selected" : ""}`}
                                aria-current={selected === ticket.id ? "true" : undefined}
                                onClick={() => {
                                  select(ticket.id);
                                }}
                              >
                                <span className="ticket-row-top">
                                  {assignmentBadge(ticket)}
                                  <strong>{ticket.requesterName}</strong>
                                  <span className={overdue(ticket) ? "urgent-text" : "muted"}>
                                    {age(ticket)}
                                  </span>
                                </span>
                                <span className="ticket-row-subject">{ticket.subject}</span>
                                {ticket.snippet && (
                                  <span className="ticket-row-snippet">{ticket.snippet}</span>
                                )}
                                {ticket.remindAt && (
                                  <span className={reminderDue(ticket) ? "urgent-text" : "muted"}>
                                    {t(
                                      reminderDue(ticket) ? "reminderDueShort" : "reminderSetShort",
                                      {
                                        date: new Intl.DateTimeFormat(initialLocale, {
                                          ...zone,
                                          dateStyle: "medium",
                                          timeStyle: "short",
                                        }).format(new Date(ticket.remindAt)),
                                      },
                                    )}
                                  </span>
                                )}
                                {(priorityOf(ticket.priority) !== "normal" ||
                                  ticket.category !== null) && (
                                  <span className="ticket-row-triage">
                                    {priorityOf(ticket.priority) !== "normal" && (
                                      <span
                                        className={`priority-badge ${priorityOf(ticket.priority)}`}
                                      >
                                        {t(priorityKey(priorityOf(ticket.priority)))}
                                      </span>
                                    )}
                                    {ticket.category !== null && (
                                      <span className="tag-chip">{ticket.category}</span>
                                    )}
                                  </span>
                                )}
                                {ticket.tags.length > 0 && (
                                  <span className="ticket-row-tags">
                                    {ticket.tags.map((tag) => (
                                      <span
                                        key={tag}
                                        className="tag-chip"
                                        style={tagStyle(
                                          projectById.get(ticket.projectId)?.tagColors[tag],
                                          textOn,
                                        )}
                                      >
                                        {tag}
                                      </span>
                                    ))}
                                  </span>
                                )}
                                <OperatorAttention
                                  item={ticket.attention ?? attention.get(ticket.id)}
                                />
                                <span className="ticket-row-meta">
                                  <TicketBadge
                                    project={projectById.get(ticket.projectId)}
                                    number={ticket.number}
                                  />
                                </span>
                              </button>
                              <TicketQuickActions
                                ticket={ticket}
                                compact
                                canClose={
                                  ticket.status !== "resolved" &&
                                  closableProjectIds.includes(ticket.projectId)
                                }
                                canReopen={
                                  ticket.status === "resolved" &&
                                  closableProjectIds.includes(ticket.projectId)
                                }
                                canTrash={erasableProjectIds.includes(ticket.projectId)}
                                onClosed={() => {
                                  refreshTicket(ticket.id);
                                }}
                                onTrashed={() => {
                                  ticketRemoved(ticket.id);
                                }}
                              />
                            </div>
                          );
                        })}
                        {!listHasEntries && (
                          <div
                            className="empty ticket-list-empty"
                            role={searching ? "status" : undefined}
                          >
                            <Inbox aria-hidden />
                            <h3>
                              {t(
                                searching
                                  ? "noSearchResults"
                                  : plainQueue
                                    ? "inboxCaughtUp"
                                    : "noTickets",
                              )}
                            </h3>
                          </div>
                        )}
                        {hasMore && (
                          <div className="list-more">
                            {pager.moreFailed && <span role="alert">{t("inboxLoadFailed")}</span>}
                            <button
                              type="button"
                              className="secondary"
                              disabled={pager.loadingMore}
                              onClick={pager.loadMore}
                            >
                              {t(pager.loadingMore ? "inboxLoading" : "showMore")}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </>
                )}
              </section>
              {selected && !pane.layout.listCollapsed && !pane.layout.conversationCollapsed && (
                <PaneResizer
                  width={pane.layout.listWidth}
                  label={t("listResize")}
                  onResize={pane.setWidth}
                  onReset={pane.resetWidth}
                  onCollapse={() => {
                    document.getElementById("toggle-ticket-list")?.focus();
                    pane.toggle("list");
                  }}
                />
              )}
              <section
                id="ticket-conversation"
                ref={conversationPane}
                className="conversation"
                data-thread-collapsed={
                  conversation !== null && collapsedThread === conversation.ticket.id
                }
                aria-label={t("ticket")}
              >
                {(!conversation || loading || conversation.ticket.id !== selected) && backToList}
                {loading || (conversation !== null && conversation.ticket.id !== selected) ? (
                  <div className="empty">{t("loading")}</div>
                ) : conversation ? (
                  <>
                    <header className="conversation-header">
                      <div className="conversation-toolbar">
                        {backToList}
                        <div className="eyebrow">
                          <TicketBadge
                            project={projectById.get(conversation.ticket.projectId)}
                            number={conversation.ticket.number}
                          />
                          <OperatorAttention
                            item={
                              selectedAttention?.id === conversation.ticket.id
                                ? (selectedAttention.value ?? undefined)
                                : attention.get(conversation.ticket.id)
                            }
                          />
                        </div>
                        <span className="status-badge">
                          {t(conversation.ticket.junkAt ? "junk" : conversation.ticket.status)}
                        </span>
                        <TicketQuickActions
                          key={conversation.ticket.id}
                          ticket={conversation.ticket}
                          canClose={
                            conversation.ticket.status !== "resolved" &&
                            !conversation.ticket.junkAt &&
                            conversation.actions.includes("ticket.resolve")
                          }
                          canReopen={
                            conversation.ticket.status === "resolved" &&
                            !conversation.ticket.junkAt &&
                            conversation.actions.includes("ticket.resolve")
                          }
                          canTrash={
                            !conversation.ticket.junkAt &&
                            conversation.actions.includes("data.erase")
                          }
                          onClosed={() => {
                            refreshTicket(conversation.ticket.id);
                          }}
                          onTrashed={() => {
                            ticketRemoved(conversation.ticket.id);
                          }}
                        />
                        <button
                          type="button"
                          className="secondary inspector-toggle"
                          aria-expanded={inspector}
                          aria-controls="ticket-inspector"
                          onClick={() => {
                            setInspector(!inspector);
                          }}
                        >
                          {t("ticketDetails")}
                          <ChevronDown size={14} aria-hidden />
                        </button>
                        {(conversation.actions.includes("ticket.reply") ||
                          conversation.actions.includes("ticket.note")) && (
                          <button
                            type="button"
                            className="icon-button thread-toggle"
                            aria-label={t("messages")}
                            title={t("messages")}
                            aria-expanded={collapsedThread !== conversation.ticket.id}
                            aria-controls="ticket-messages"
                            onClick={() => {
                              setCollapsedThread(
                                collapsedThread === conversation.ticket.id
                                  ? null
                                  : conversation.ticket.id,
                              );
                            }}
                          >
                            {collapsedThread === conversation.ticket.id ? (
                              <PanelTopOpen size={16} aria-hidden />
                            ) : (
                              <PanelTopClose size={16} aria-hidden />
                            )}
                          </button>
                        )}
                      </div>
                      <div className="conversation-subject">
                        <h2 title={conversation.ticket.subject}>{conversation.ticket.subject}</h2>
                        <p>
                          {formatMailbox({
                            name: conversation.ticket.requesterName,
                            address: conversation.ticket.requesterEmail,
                          })}
                        </p>
                      </div>
                      <div
                        id="ticket-inspector"
                        className={`ticket-tools${inspector ? " open" : ""}`}
                      >
                        <div className="inspector-group">
                          <span className="inspector-title">{t("ticketGroupHandling")}</span>
                          {!conversation.ticket.junkAt && (
                            <Assignment
                              key={`${conversation.ticket.id}:${String(conversation.ticket.revision)}:${conversation.aiWork?.state ?? ""}:${conversation.assignee?.id ?? ""}`}
                              ticketId={conversation.ticket.id}
                              revision={conversation.ticket.revision}
                              assignee={conversation.assignee}
                              aiWork={conversation.aiWork}
                              canAssign={conversation.actions.includes("ticket.assign")}
                              onChanged={() => {
                                void fetch(`/api/v1/tickets/${conversation.ticket.id}`)
                                  .then(async (response) => {
                                    if (response.ok)
                                      setConversation(
                                        conversationSchema.parse(await response.json()),
                                      );
                                  })
                                  .catch(() => undefined);
                                transition(() => {
                                  router.refresh();
                                });
                              }}
                            />
                          )}
                          {conversation.actions.includes("ticket.assign") &&
                            !conversation.ticket.junkAt && (
                              <Triage
                                key={`${conversation.ticket.id}:triage:${conversation.ticket.priority}:${conversation.ticket.category ?? ""}`}
                                ticketId={conversation.ticket.id}
                                priority={conversation.ticket.priority}
                                category={conversation.ticket.category}
                                categories={
                                  projectById.get(conversation.ticket.projectId)?.categories ?? []
                                }
                                onChanged={refreshTicket}
                              />
                            )}
                        </div>
                        <div className="inspector-group">
                          <span className="inspector-title">{t("ticketGroupOrganise")}</span>
                          {conversation.actions.includes("ticket.note") &&
                            !conversation.ticket.junkAt && (
                              <Tags
                                key={`${conversation.ticket.id}:tags`}
                                ticketId={conversation.ticket.id}
                                projectId={conversation.ticket.projectId}
                                tags={conversation.ticket.tags}
                                colors={
                                  projectById.get(conversation.ticket.projectId)?.tagColors ?? {}
                                }
                                onChanged={refreshTicket}
                              />
                            )}
                          {conversation.actions.includes("ticket.note") &&
                            !conversation.ticket.junkAt && (
                              <Reminder
                                key={`${conversation.ticket.id}:${conversation.ticket.remindAt ?? ""}`}
                                ticketId={conversation.ticket.id}
                                remindAt={conversation.ticket.remindAt}
                                now={now}
                                locale={initialLocale}
                                onChanged={refreshTicket}
                              />
                            )}
                        </div>
                        <div className="inspector-group">
                          <span className="inspector-title">{t("ticketGroupShare")}</span>
                          {conversation.actions.includes("ticket.reply") &&
                            !conversation.ticket.junkAt && (
                              <PortalLink
                                key={`${conversation.ticket.id}:portal`}
                                ticketId={conversation.ticket.id}
                                locale={initialLocale}
                              />
                            )}
                          {!conversation.ticket.junkAt && (
                            <details className="ticket-knowledge">
                              <summary>{t("knowledgeToggle")}</summary>
                              <Knowledge
                                key={conversation.ticket.id}
                                ticketId={conversation.ticket.id}
                                locale={initialLocale}
                              />
                            </details>
                          )}
                          {!conversation.ticket.junkAt && (
                            <Issues
                              key={`${conversation.ticket.id}:issues`}
                              ticketId={conversation.ticket.id}
                              canNote={conversation.actions.includes("ticket.note")}
                              canPublish={conversation.actions.includes("github.publish")}
                            />
                          )}
                        </div>
                        <div className="inspector-group inspector-danger">
                          {conversation.actions.includes("data.erase") &&
                            !conversation.ticket.junkAt && (
                              <>
                                <span className="inspector-title">{t("ticketGroupPrivacy")}</span>
                                <EraseTicket
                                  ticketId={conversation.ticket.id}
                                  subject={conversation.ticket.subject}
                                  labelKey="privacyEraseTicketButton"
                                  onErased={() => {
                                    ticketRemoved(conversation.ticket.id);
                                  }}
                                />
                              </>
                            )}
                          {conversation.actions.includes("ticket.junk") &&
                            !conversation.ticket.junkAt && (
                              <button
                                type="button"
                                className="secondary"
                                onClick={() => {
                                  void moveToJunk();
                                }}
                              >
                                {t("moveToJunk")}
                              </button>
                            )}
                        </div>
                      </div>
                    </header>
                    <div
                      id="ticket-messages"
                      className="message-list"
                      hidden={collapsedThread === conversation.ticket.id}
                      ref={messageList}
                      onScroll={(event) => {
                        const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
                        followsMessages.current = scrollHeight - scrollTop - clientHeight < 48;
                      }}
                      role="region"
                      aria-label={t("messages")}
                      tabIndex={0}
                    >
                      {conversation.messages.map((message) => (
                        <article
                          key={message.id}
                          className={`message ${message.internal ? "internal-message" : ""}`}
                        >
                          <header>
                            <span className="avatar">{message.authorName.slice(0, 1)}</span>
                            <strong>{message.authorName}</strong>
                            {message.internal && (
                              <span className="status-badge">{t("internal")}</span>
                            )}
                            {message.authorType === "system" && (
                              <span className="status-badge">{t("acknowledgement")}</span>
                            )}
                            <time dateTime={message.createdAt}>
                              {new Intl.DateTimeFormat(initialLocale, {
                                ...zone,
                                dateStyle: "medium",
                                timeStyle: "short",
                              }).format(new Date(message.createdAt))}
                            </time>
                            {conversation.actions.includes("data.erase") && (
                              <EraseMessage
                                messageId={message.id}
                                messageList={messageList}
                                onErased={refreshTicket}
                              />
                            )}
                          </header>
                          <div
                            className="prose"
                            dangerouslySetInnerHTML={{ __html: message.html }}
                          />
                          {message.authorType === "customer" &&
                            (message.extraction === "ai" ||
                              message.extractionFailure !== null ||
                              message.junkCheck === "uncertain" ||
                              message.junkCheck === "failed" ||
                              !!message.checks) && (
                              <div className="message-checks">
                                {message.extraction === "ai" && (
                                  <details>
                                    <summary className="muted">{t("extractionAi")}</summary>
                                    <pre className="parser-text">{message.parserMarkdown}</pre>
                                  </details>
                                )}
                                {message.extractionFailure !== null && (
                                  <small className="attention">
                                    {t("extractionFailed", { code: message.extractionFailure })}
                                  </small>
                                )}
                                {(message.junkCheck === "uncertain" ||
                                  message.junkCheck === "failed") && (
                                  <small className="attention">
                                    {t(
                                      message.junkCheck === "uncertain"
                                        ? "junkCheckUncertain"
                                        : "junkCheckFailed",
                                    )}
                                  </small>
                                )}
                                {message.checks && <SenderChecks checks={message.checks} />}
                              </div>
                            )}
                          {message.authorType !== "system" && (
                            <MessageActions
                              message={message}
                              canRemoveTranslation={conversation.actions.includes("ticket.reply")}
                              incomingLanguage={incomingLanguage}
                              locale={initialLocale}
                            />
                          )}
                          {message.attachments.length > 0 && (
                            <ul className="attachments" aria-label={t("attachments")}>
                              {message.attachments.map((file) => (
                                <li key={file.id}>
                                  {file.refusal ? (
                                    <span className="refused">
                                      {file.filename}:{" "}
                                      {file.refusal.startsWith(malwarePrefix)
                                        ? t("attachmentMalware", {
                                            signature: file.refusal.slice(malwarePrefix.length),
                                          })
                                        : t(refusals[file.refusal] ?? "attachmentRefused")}
                                    </span>
                                  ) : (
                                    <a href={`/api/v1/attachments/${file.id}`} download>
                                      {file.filename}
                                    </a>
                                  )}
                                  <small>{formatSize(file.size, initialLocale)}</small>
                                </li>
                              ))}
                            </ul>
                          )}
                          {message.deliveryState === "draft" && (
                            <div className="draft-note">
                              <small className="delivery-state attention">
                                {t("draftNotSent")}
                              </small>
                              {message.links.length > 0 && (
                                <div className="draft-links">
                                  <strong>{t("draftLinks")}</strong>
                                  <ul>
                                    {message.links.map((link) => (
                                      <li key={`${link.text}\n${link.url}`}>
                                        <span>{link.text || link.url}</span>
                                        {" → "}
                                        <code>{link.url}</code>
                                        {link.misleading && (
                                          <span className="attention">
                                            {" "}
                                            {t("draftLinkMisleading")}
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                              {conversation.actions.includes("ticket.reply") && (
                                <span className="configuration-actions">
                                  <button
                                    type="button"
                                    className="primary"
                                    onClick={() => {
                                      void draftAction(message.id, "send");
                                    }}
                                  >
                                    {t("draftSend")}
                                  </button>
                                  <button
                                    type="button"
                                    className="secondary"
                                    onClick={() => {
                                      void draftAction(message.id, "discard");
                                    }}
                                  >
                                    {t("draftDiscard")}
                                  </button>
                                </span>
                              )}
                            </div>
                          )}
                          {message.deliveryState === "discarded" && (
                            <small className="delivery-state">{t("draftDiscarded")}</small>
                          )}
                          {message.deliveryState === "skipped" && (
                            <small className="delivery-state">{t("reminderSkipped")}</small>
                          )}
                          {["queued", "sent", "review"].includes(message.deliveryState) && (
                            <small
                              className={
                                message.deliveryState === "review"
                                  ? "delivery-state attention"
                                  : "delivery-state"
                              }
                            >
                              {t(
                                message.deliveryState === "review"
                                  ? (deliveryErrors[message.deliveryError ?? ""] ??
                                      "deliveryFailed")
                                  : message.deliveryState,
                              )}
                            </small>
                          )}
                        </article>
                      ))}
                    </div>
                    {(conversation.actions.includes("ticket.reply") ||
                      conversation.actions.includes("ticket.note")) && (
                      <TicketComposer
                        key={conversation.ticket.id}
                        conversation={conversation}
                        incomingLanguage={incomingLanguage}
                        composer={composer}
                        workspaceEnabled={workspaceEnabled}
                        operatorId={operator.id}
                        initialLocale={initialLocale}
                        onError={(key, seconds) => {
                          setError(key);
                          setErrorWait(key && seconds ? { key, seconds } : null);
                        }}
                        onAccepted={() => {
                          followsMessages.current = true;
                          refreshTicket();
                        }}
                        onSendNext={
                          workspaceEnabled
                            ? () => {
                                void nextWork(conversation.ticket.id);
                              }
                            : undefined
                        }
                      />
                    )}
                  </>
                ) : (
                  <div className="empty">
                    <Layers3 size={32} />
                    <h2>{t(view === "draftFolder" ? "chooseDraft" : "chooseTicket")}</h2>
                  </div>
                )}
                {error === "ticketLoadFailed" && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      retryTicket((n) => n + 1);
                    }}
                  >
                    {t("retryLoad")}
                  </button>
                )}
                {error && (
                  <p className="error conversation-error" role="alert">
                    {errorWait?.key === error && error in assistWaits
                      ? t(assistWaits[error] ?? "assistFailed", {
                          when: waitText(errorWait.seconds, initialLocale),
                        })
                      : t(error)}
                  </p>
                )}
              </section>
            </div>
          )}
        </main>
      </div>
    </>
  );
}
