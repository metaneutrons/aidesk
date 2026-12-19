import { provisionDemoMailbox } from "../src/server/demo-mail";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { actions, type Action } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import { account, memberships, messages, projects, tickets, user } from "../src/server/db/schema";
import { demoPairing, demoWebEmail } from "../src/server/env";
import { initializeStorage } from "../src/server/storage";

// Puts a demonstration installation back to its invented content: the database is emptied, migrated and filled
// with three projects and their tickets. It runs only where DEMO_PAIRING_CODE is accepted, which needs
// ISOLATED=true (see env.ts), so it can never empty an installation that works with real mail. The times are
// relative to the run, so a nightly reset keeps overdue tickets overdue and reminders due.
const demo = demoPairing();
if (!demo)
  throw new Error("demo-reset runs only on an isolated installation with DEMO_PAIRING_CODE set.");

// Validate the review-only credential before touching the current dataset.
const reviewHash = demoWebEmail()
  ? readFileSync("/run/secrets/demo_password_hash", "utf8").trim()
  : undefined;
if (reviewHash !== undefined && !/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(reviewHash)) {
  throw new Error("Invalid demo password hash");
}
const reviewActions: Action[] = [
  "project.read",
  "ticket.read",
  "ticket.read_files",
  "ticket.reply",
  "ticket.outbound",
  "ticket.note",
  "ticket.assign",
  "ticket.resolve",
  "ticket.junk",
  // The native apps offer Move to Trash; the nightly reset puts erased demo content back.
  "data.erase",
];
const sql = sqlClient();
await sql`drop schema if exists drizzle cascade`;
await sql`drop schema if exists public cascade`;
await sql`create schema public`;
await migrate(db(), { migrationsFolder: "drizzle" });
await initializeStorage();

interface Line {
  from: "customer" | "team" | "note";
  hoursAgo: number;
  text: string;
}
type State =
  | { kind: "needsReply" }
  | { kind: "waiting" }
  | { kind: "resolved" }
  | { kind: "junk" }
  | { kind: "trash" };
// Keep the demo accounts unique while using the configured review mailbox.
const alias = (name: "sam" | "lena") => demo.email.replace("@", `+${name}@`);
const operators = {
  alex: { name: "Alex Morgan", color: "#2563eb", email: demo.email, owner: true },
  sam: { name: "Sam Rivera", color: "#0f766e", email: alias("sam"), owner: false },
  lena: { name: "Lena Weber", color: "#a855f7", email: alias("lena"), owner: false },
};
type Operator = keyof typeof operators;

interface DemoTicket {
  subject: string;
  name: string;
  email: string;
  language: "en" | "de";
  state: State;
  lines: Line[];
  priority?: "low" | "normal" | "high" | "urgent";
  remindInHours?: number;
  assignee?: Operator;
  tags?: string[];
}
interface DemoProject {
  slug: string;
  name: string;
  color: string;
  language: "en" | "de";
  team: string;
  tickets: DemoTicket[];
}

const projectsToCreate: DemoProject[] = [
  {
    slug: "northwind",
    name: "Northwind Outdoor",
    color: "#2f8f5b",
    language: "en",
    team: "Northwind Support",
    tickets: [
      {
        subject: "Tent pole snapped on the first trip",
        assignee: "lena",
        name: "Jamie Carter",
        email: "jamie.carter@example.com",
        language: "en",
        state: { kind: "needsReply" },
        priority: "high",
        tags: ["warranty"],
        lines: [
          {
            from: "customer",
            hoursAgo: 30,
            text: "Hi,\n\nOne of the poles of my Ridge 2 tent snapped on the very first night. I bought it three weeks ago. Can you send a replacement?\n\nThanks,\nJamie",
          },
        ],
      },
      {
        subject: "Where is my order #10482?",
        assignee: "sam",
        name: "Priya Nair",
        email: "priya.nair@example.org",
        language: "en",
        state: { kind: "needsReply" },
        lines: [
          {
            from: "customer",
            hoursAgo: 5,
            text: "Hello, I ordered a sleeping bag last Monday and the tracking page has not changed since Wednesday. Could you check what happened?",
          },
        ],
      },
      {
        subject: "Size advice for hiking boots",
        name: "Lukas Meyer",
        email: "lukas.meyer@example.net",
        language: "en",
        state: { kind: "waiting" },
        lines: [
          {
            from: "customer",
            hoursAgo: 52,
            text: "I usually wear 44 in sneakers. Which size of the Summit boot would you recommend?",
          },
          {
            from: "team",
            hoursAgo: 48,
            text: "Hi Lukas,\n\nthe Summit runs a little small, so we recommend 44.5 or 45 if you wear thick socks. Do you hike mostly in summer or also in winter?\n\nBest regards\nNorthwind Support",
          },
        ],
      },
      {
        subject: "Return of a rain jacket",
        assignee: "sam",
        name: "Emma Johansson",
        email: "emma.j@example.com",
        language: "en",
        state: { kind: "resolved" },
        lines: [
          {
            from: "customer",
            hoursAgo: 120,
            text: "The jacket is too big. How do I return it?",
          },
          {
            from: "team",
            hoursAgo: 118,
            text: "Hi Emma,\n\nyou can use the return label in the parcel. The refund follows within five days of arrival.\n\nBest regards\nNorthwind Support",
          },
          { from: "customer", hoursAgo: 100, text: "Thanks, it is on its way." },
        ],
      },
      {
        subject: "Bulk order for our scout group",
        name: "Daniel Okafor",
        email: "daniel.okafor@example.org",
        language: "en",
        state: { kind: "needsReply" },
        remindInHours: -2,
        assignee: "alex",
        lines: [
          {
            from: "customer",
            hoursAgo: 20,
            text: "We need 24 sleeping mats for our scout group in May. Do you offer a discount for groups?",
          },
          {
            from: "note",
            hoursAgo: 18,
            text: "Asked sales for the group price, answer expected tomorrow.",
          },
        ],
      },
      {
        subject: "Stove does not ignite",
        name: "Sofia Rossi",
        email: "sofia.rossi@example.net",
        language: "en",
        state: { kind: "needsReply" },
        priority: "urgent",
        lines: [
          {
            from: "customer",
            hoursAgo: 2,
            text: "My camping stove stopped igniting. I leave for a trek on Saturday, is there anything I can try?",
          },
        ],
      },
      {
        subject: "Congratulations, you won a prize",
        name: "Prize Center",
        email: "winner@example.invalid",
        language: "en",
        state: { kind: "junk" },
        lines: [
          { from: "customer", hoursAgo: 8, text: "Claim your prize now by clicking the link." },
        ],
      },
    ],
  },
  {
    slug: "bergblick",
    name: "Bergblick Software",
    color: "#c2843c",
    language: "de",
    team: "Bergblick Support",
    tickets: [
      {
        subject: "Rechnung doppelt abgebucht",
        name: "Anna Schulz",
        email: "anna.schulz@example.com",
        language: "de",
        state: { kind: "needsReply" },
        priority: "high",
        tags: ["abrechnung"],
        lines: [
          {
            from: "customer",
            hoursAgo: 26,
            text: "Hallo,\n\nfür den November wurde unsere Lizenz zweimal abgebucht. Könnt ihr den doppelten Betrag zurückerstatten?\n\nViele Grüße\nAnna Schulz",
          },
        ],
      },
      {
        subject: "Export nach Excel bricht ab",
        assignee: "lena",
        name: "Thomas Wagner",
        email: "t.wagner@example.org",
        language: "de",
        state: { kind: "needsReply" },
        lines: [
          {
            from: "customer",
            hoursAgo: 4,
            text: "Beim Export von mehr als 5000 Zeilen bricht die Anwendung mit einer Fehlermeldung ab. Gibt es eine Grenze?",
          },
        ],
      },
      {
        subject: "Zugang für neue Mitarbeiterin",
        name: "Mehmet Yilmaz",
        email: "m.yilmaz@example.net",
        language: "de",
        state: { kind: "waiting" },
        lines: [
          {
            from: "customer",
            hoursAgo: 30,
            text: "Wie lege ich einen Zugang für eine neue Kollegin an?",
          },
          {
            from: "team",
            hoursAgo: 28,
            text: "Hallo Herr Yilmaz,\n\nunter Einstellungen → Team können Sie eine Einladung verschicken. Soll die Kollegin Administratorrechte bekommen?\n\nViele Grüße\nBergblick Support",
          },
        ],
      },
      {
        subject: "Schulung für das Team",
        name: "Julia Becker",
        email: "julia.becker@example.com",
        language: "de",
        state: { kind: "needsReply" },
        remindInHours: 20,
        lines: [
          {
            from: "customer",
            hoursAgo: 10,
            text: "Bietet ihr eine Online-Schulung für fünf Personen an? Gern im Januar.",
          },
        ],
      },
      {
        subject: "Passwort zurücksetzen funktioniert nicht",
        assignee: "lena",
        name: "Felix Hoffmann",
        email: "felix.hoffmann@example.org",
        language: "de",
        state: { kind: "resolved" },
        lines: [
          {
            from: "customer",
            hoursAgo: 80,
            text: "Ich bekomme keine Mail zum Zurücksetzen des Passworts.",
          },
          {
            from: "team",
            hoursAgo: 78,
            text: "Hallo Herr Hoffmann,\n\nbitte prüfen Sie den Spam-Ordner. Wir haben die Mail eben erneut ausgelöst.\n\nViele Grüße\nBergblick Support",
          },
          { from: "customer", hoursAgo: 77, text: "Gefunden, danke!" },
        ],
      },
      {
        subject: "Testanfrage",
        name: "Test",
        email: "test@example.com",
        language: "de",
        state: { kind: "trash" },
        lines: [{ from: "customer", hoursAgo: 60, text: "Nur ein Test, bitte ignorieren." }],
      },
    ],
  },
  {
    slug: "lumen",
    name: "Atelier Lumen",
    color: "#7a5bd6",
    language: "en",
    team: "Atelier Lumen",
    tickets: [
      {
        subject: "Custom lamp shade in dark green?",
        name: "Claire Dubois",
        email: "claire.dubois@example.com",
        language: "en",
        state: { kind: "needsReply" },
        lines: [
          {
            from: "customer",
            hoursAgo: 7,
            text: "Do you make the Halo lamp shade in dark green? I would need two.",
          },
        ],
      },
      {
        subject: "Lieferung nach Österreich",
        name: "Markus Gruber",
        email: "markus.gruber@example.net",
        language: "de",
        state: { kind: "needsReply" },
        lines: [
          {
            from: "customer",
            hoursAgo: 15,
            text: "Liefert ihr auch nach Österreich, und wie hoch sind die Versandkosten?",
          },
        ],
      },
      {
        subject: "Workshop gift voucher",
        name: "Olivia Brown",
        email: "olivia.brown@example.org",
        language: "en",
        state: { kind: "resolved" },
        lines: [
          {
            from: "customer",
            hoursAgo: 200,
            text: "Can I buy a voucher for your ceramics workshop as a gift?",
          },
          {
            from: "team",
            hoursAgo: 196,
            text: "Hi Olivia,\n\nyes, vouchers are available in our shop and valid for twelve months.\n\nWarm regards\nAtelier Lumen",
          },
        ],
      },
    ],
  },
];

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
const operatorIds = { alex: randomUUID(), sam: randomUUID(), lena: randomUUID() };
const operatorKeys: Operator[] = ["alex", "sam", "lena"];
const demoResponderActions: Action[] = ["project.read", "ticket.read", "ticket.reply"];
await db().transaction(async (tx) => {
  await tx.insert(user).values(
    operatorKeys.map((key) => ({
      id: operatorIds[key],
      name: operators[key].name,
      assignmentColor: operators[key].color,
      email: operators[key].email,
      emailVerified: true,
      owner: !reviewHash && operators[key].owner,
    })),
  );
  if (reviewHash) {
    await tx.insert(account).values({
      id: randomUUID(),
      accountId: operatorIds.alex,
      userId: operatorIds.alex,
      providerId: "credential",
      password: reviewHash,
    });
  }
  for (const definition of projectsToCreate) {
    const [project] = await tx
      .insert(projects)
      .values({
        slug: definition.slug,
        name: definition.name,
        color: definition.color,
        defaultLanguage: definition.language,
        settings: { demonstration: true },
      })
      .returning();
    if (!project) throw new Error("Project creation failed");
    await provisionDemoMailbox(tx, project.id);
    await tx.insert(memberships).values(
      operatorKeys.map((key) => ({
        userId: operatorIds[key],
        projectId: project.id,
        actions:
          key === "alex" ? (reviewHash ? reviewActions : [...actions]) : demoResponderActions,
      })),
    );
    for (const item of definition.tickets) {
      const lastCustomer = Math.min(
        ...item.lines.filter((line) => line.from === "customer").map((line) => line.hoursAgo),
      );
      const lastTeam = Math.min(
        ...item.lines.filter((line) => line.from === "team").map((line) => line.hoursAgo),
      );
      const first = Math.max(...item.lines.map((line) => line.hoursAgo));
      const state = item.state.kind;
      const [ticket] = await tx
        .insert(tickets)
        .values({
          projectId: project.id,
          subject: item.subject,
          requesterName: item.name,
          requesterEmail: item.email,
          language: item.language,
          status: state === "waiting" ? "waiting" : state === "resolved" ? "resolved" : "open",
          pendingSince: state === "needsReply" || state === "junk" ? ago(lastCustomer) : null,
          waitingSince: state === "waiting" ? ago(lastTeam) : null,
          resolvedAt: state === "resolved" ? ago(Math.max(0, lastCustomer - 1)) : null,
          junkAt: state === "junk" ? ago(lastCustomer) : null,
          junkReason: state === "junk" ? "Marked as junk" : null,
          trashedAt: state === "trash" ? ago(lastCustomer - 1) : null,
          remindAt:
            item.remindInHours === undefined
              ? null
              : new Date(Date.now() + item.remindInHours * 3_600_000),
          assigneeUserId: item.assignee ? operatorIds[item.assignee] : null,
          priority: item.priority ?? "normal",
          tags: item.tags ?? [],
          createdAt: ago(first),
          updatedAt: ago(Math.min(...item.lines.map((line) => line.hoursAgo))),
        })
        .returning();
      if (!ticket) throw new Error("Ticket creation failed");
      for (const line of item.lines) {
        const fromCustomer = line.from === "customer";
        await tx.insert(messages).values({
          ticketId: ticket.id,
          authorType: fromCustomer ? "customer" : "human",
          authorName: fromCustomer ? item.name : definition.team,
          authorEmail: fromCustomer ? item.email : null,
          internal: line.from === "note",
          markdown: line.text,
          language: item.language,
          deliveryState: fromCustomer ? "received" : line.from === "note" ? "internal" : "sent",
          createdAt: ago(line.hoursAgo),
        });
      }
    }
  }
});
await sql.end();
console.log(`Demonstration content restored: ${String(projectsToCreate.length)} projects.`);
