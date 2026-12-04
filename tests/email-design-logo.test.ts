import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import { audit, emailDesignLogos, memberships, projects, user } from "../src/server/db/schema";
import {
  emailDesignLogoInput,
  getEmailDesignLogo,
  MAX_EMAIL_DESIGN_LOGO_SVG_BYTES,
  renderEmailDesignLogoSvg,
  saveEmailDesignLogo,
} from "../src/server/email-design-logo";
import { DomainError } from "../src/server/errors";
import type { Principal } from "../src/domain/permissions";

const projectId = randomUUID();
const otherProjectId = randomUUID();
const managerId = "logo-manager-" + randomUUID();
const manager: Principal = {
  id: managerId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.manage"] }],
};
const basicSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><path d="M4 4 L116 4 L60 56 Z" fill="#3267d5" stroke="#112233" stroke-width="2"/></svg>';

beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Logo A", slug: "logo-a-" + projectId },
      { id: otherProjectId, name: "Logo B", slug: "logo-b-" + otherProjectId },
    ]);
  await db()
    .insert(user)
    .values({
      id: managerId,
      name: "Logo manager",
      email: managerId + "@example.test",
    });
  await db()
    .insert(memberships)
    .values({
      userId: managerId,
      projectId,
      actions: ["project.manage"],
    });
});

afterAll(async () => {
  await db()
    .delete(audit)
    .where(inArray(audit.projectId, [projectId, otherProjectId]));
  await db()
    .delete(projects)
    .where(inArray(projects.id, [projectId, otherProjectId]));
  await db().delete(user).where(eq(user.id, managerId));
  await sqlClient().end();
});

describe("email design logo SVG validation", () => {
  it("rasterizes basic paths into bounded PNG and extracts a small hex palette", () => {
    const rendered = renderEmailDesignLogoSvg(basicSvg);
    expect(rendered.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(rendered.png.length).toBeLessThan(2 * 1024 * 1024);
    expect(rendered.preview).toMatch(/^data:image\/png;base64,/);
    expect(rendered.colors).toEqual(["#3267d5", "#112233"]);
    expect(
      renderEmailDesignLogoSvg(
        '<svg width="80" height="40"><rect width="80" height="40" fill="navy"/></svg>',
      ).png.length,
    ).toBeGreaterThan(33);
  });

  it.each([
    '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg width="10" height="10"/>',
    '<svg width="10" height="10"><script>alert(1)</script></svg>',
    '<svg width="10" height="10" onload="alert(1)"><path d="M0 0L1 1"/></svg>',
    '<svg width="10" height="10"><image href="https://example.test/a.png"/></svg>',
    '<svg width="10" height="10"><path d="M0 0L1 1" fill="url(https://example.test/a.svg#paint)"/></svg>',
    '<svg width="10" height="10"><path d="M0 0L1 1" style="fill:red"/></svg>',
  ])("rejects active, external, DTD, or unsupported markup", (svg) => {
    expect(() => renderEmailDesignLogoSvg(svg)).toThrow(DomainError);
  });

  it("rejects clip and mask reference cycles inside definitions", () => {
    const svg =
      '<svg width="10" height="10"><defs><clipPath id="crop"><path d="M0 0L1 1" clip-path="url(#crop)"/></clipPath></defs><rect width="10" height="10" clip-path="url(#crop)"/></svg>';
    expect(() => renderEmailDesignLogoSvg(svg)).toThrow(DomainError);
  });

  it("rejects encoded and structural complexity over the configured bounds", () => {
    expect(
      emailDesignLogoInput.safeParse({ svg: "x".repeat(MAX_EMAIL_DESIGN_LOGO_SVG_BYTES + 1) })
        .success,
    ).toBe(false);
    expect(() => renderEmailDesignLogoSvg("<svg>" + "<path/>".repeat(250) + "</svg>")).toThrow(
      DomainError,
    );
    const path = "M0 0 " + "L1 1 ".repeat(2_000);
    expect(() =>
      renderEmailDesignLogoSvg('<svg width="10" height="10"><path d="' + path + '"/></svg>'),
    ).toThrow(DomainError);
  });
});

describe("email design logo storage", () => {
  it("deduplicates within a project, returns PNG only, and hides cross-project assets", async () => {
    const first = await saveEmailDesignLogo(manager, projectId, { svg: basicSvg });
    const duplicate = await saveEmailDesignLogo(manager, projectId, { svg: basicSvg });
    expect(first.id).toBe(duplicate.id);
    expect(Object.keys(first).sort()).toEqual(["id", "preview"]);
    expect(first.preview).toMatch(/^data:image\/png;base64,/);

    const stored = await getEmailDesignLogo(projectId, first.id);
    expect(stored.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(stored.colors).toEqual(["#3267d5", "#112233"]);
    await expect(getEmailDesignLogo(otherProjectId, first.id)).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
  });

  it("requires an active human manager and refuses writes to archived projects", async () => {
    await expect(
      saveEmailDesignLogo({ ...manager, kind: "agent" }, projectId, { svg: basicSvg }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    await expect(
      saveEmailDesignLogo({ ...manager, active: false }, projectId, { svg: basicSvg }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    await db().update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, projectId));
    try {
      await expect(
        saveEmailDesignLogo(manager, projectId, { svg: basicSvg }),
      ).rejects.toMatchObject({
        code: "project_archived",
        status: 409,
      });
    } finally {
      await db().update(projects).set({ archivedAt: null }).where(eq(projects.id, projectId));
    }
  });

  it("stores PNG bytes and the derived color list without retaining SVG source", async () => {
    const response = await saveEmailDesignLogo(manager, projectId, { svg: basicSvg });
    const [row] = await db()
      .select({
        png: emailDesignLogos.png,
        colors: emailDesignLogos.colors,
        bytes: emailDesignLogos.bytes,
      })
      .from(emailDesignLogos)
      .where(eq(emailDesignLogos.id, response.id));
    expect(row?.bytes).toBe(row?.png.length);
    expect(row?.colors).toEqual(["#3267d5", "#112233"]);
    expect("svg" in (row ?? {})).toBe(false);
  });
});
