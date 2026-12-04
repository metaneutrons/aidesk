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
const shapeSvg = (attributes: string, root = 'width="20" height="20"') =>
  "<svg " + root + '><path d="M0 0L10 10Z" ' + attributes + "/></svg>";
const rectSvg = (attributes: string) =>
  '<svg width="20" height="20"><rect x="0" y="0" ' + attributes + "/></svg>";
const polylineSvg = (attributes: string) =>
  '<svg width="20" height="20"><polyline ' + attributes + "/></svg>";
const stopSvg = (attributes: string) =>
  '<svg width="20" height="20"><defs><linearGradient id="paint"><stop ' +
  (attributes.includes("offset=") ? "" : 'offset="0" ') +
  attributes +
  '/></linearGradient></defs><rect width="20" height="20" fill="url(#paint)"/></svg>';
const pathSvg = (attributes: string) =>
  '<svg width="20" height="20"><path ' + attributes + "/></svg>";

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

  it("rasterizes the supported static SVG shape and paint subset", () => {
    const completeSvg = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="120px" height="60px" preserveAspectRatio="xMinYMin slice" fill="#abc" opacity="1">',
      "  <defs>",
      '<linearGradient id="linear" x1="0" y1="0" x2="1" y2="1" gradientUnits="objectBoundingBox" gradientTransform="rotate(5)" spreadMethod="reflect">',
      '<stop offset="0%" stop-color="#f00" stop-opacity=".5"/>',
      '<stop offset="1" stop-color="navy"/>',
      "</linearGradient>",
      '<radialGradient id="radial" cx="0.5" cy="0.5" r="0.5" fx="0.5" fy="0.4" fr="0.1" gradientUnits="userSpaceOnUse" gradientTransform="matrix(1 0 0 1 0 0)" spreadMethod="repeat">',
      '<stop offset="0" stop-color="orange"/>',
      '<stop offset="1" stop-color="white"/>',
      "</radialGradient>",
      '<clipPath id="crop" clipPathUnits="userSpaceOnUse" transform="translate(1 1)"><circle cx="20" cy="20" r="19"/></clipPath>',
      '<mask id="fade" x="0" y="0" width="100" height="100" maskUnits="objectBoundingBox" maskContentUnits="userSpaceOnUse"><rect x="0" y="0" width="100" height="100" fill="white"/></mask>',
      "  </defs>",
      '<g id="group" transform="translate(2 3) scale(1.1) rotate(5) skewX(2) skewY(-2)" stroke="#123456" stroke-width="2px" stroke-miterlimit="4" stroke-dasharray="2, 4" stroke-dashoffset="-1" stroke-linecap="round" stroke-linejoin="bevel" fill-rule="evenodd" clip-rule="nonzero" fill-opacity=".5" stroke-opacity="1">',
      '<path id="curve" d="M1 1 C2 2 3 3 4 4 Z"/>',
      '<rect x="-1" y="0" width="10px" height="10px" rx="1" ry="2"/>',
      '<circle cx="6" cy="6" r="4"/>',
      '<ellipse cx="9" cy="9" rx="3" ry="2"/>',
      '<line x1="1" y1="2" x2="3" y2="4"/>',
      '<polyline points="0,0 1,1 2,0"/>',
      '<polygon points="0 0 2 0 2 2"/>',
      "  </g>",
      '<rect width="100" height="60" fill="url(#radial)" clip-path="url(#crop)" mask="url(#fade)"/>',
      "</svg>",
    ].join("\n");
    const rendered = renderEmailDesignLogoSvg(completeSvg);
    expect(rendered.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(rendered.colors).toEqual(
      expect.arrayContaining(["#aabbcc", "#123456", "#ff0000", "#000080", "#ffa500", "#ffffff"]),
    );
    expect(rendered.colors).toHaveLength(6);
  });

  it.each([
    {
      name: "viewBox dimensions without explicit size",
      svg: '<svg viewBox="0 0 40 20"><path d="M0 0L40 20Z"/></svg>',
    },
    {
      name: "width plus viewBox derives height",
      svg: '<svg width="80" viewBox="0 0 40 20"><path d="M0 0L40 20Z"/></svg>',
    },
    {
      name: "height plus viewBox derives width",
      svg: '<svg height="40px" viewBox="0 0 40 20"><path d="M0 0L40 20Z"/></svg>',
    },
    {
      name: "explicit dimensions with no viewBox",
      svg: '<svg width="40px" height="20px" preserveAspectRatio="none"><path d="M0 0L40 20Z"/></svg>',
    },
    {
      name: "explicit dimensions and a custom viewBox",
      svg: '<svg width="60" height="30" viewBox="-10 -5 40 20" preserveAspectRatio="xMaxYMax meet"><path d="M0 0L10 10Z"/></svg>',
    },
    {
      name: "a named color and short alpha hex paint",
      svg: '<svg width="20" height="20"><rect width="20" height="20" fill="red" stroke="#1234"/></svg>',
    },
  ])("accepts legitimate size and palette form: $name", ({ svg }) => {
    expect(renderEmailDesignLogoSvg(svg).png.length).toBeGreaterThan(33);
  });

  it.each([
    {
      name: "a DTD even without entity references",
      svg: '<!DOCTYPE svg><svg width="10" height="10"><path d="M0 0L1 1"/></svg>',
    },
    {
      name: "a processing instruction",
      svg: '<?processor do-work?><svg width="10" height="10"><path d="M0 0L1 1"/></svg>',
    },
    {
      name: "an XML comment",
      svg: '<svg width="10" height="10"><!-- retained payload --><path d="M0 0L1 1"/></svg>',
    },
    {
      name: "a CDATA section",
      svg: '<svg width="10" height="10"><![CDATA[hidden text]]><path d="M0 0L1 1"/></svg>',
    },
    {
      name: "visible text",
      svg: '<svg width="10" height="10">brand</svg>',
    },
    {
      name: "malformed XML",
      svg: '<svg width="10" height="10"><path d="M0 0L1 1"></svg>',
    },
    {
      name: "more than one document element",
      svg: '<svg width="10" height="10"/><svg width="10" height="10"/>',
    },
    {
      name: "an unsupported XML encoding",
      svg: '<?xml version="1.0" encoding="ISO-8859-1"?><svg width="10" height="10"/>',
    },
    {
      name: "an unsupported XML version",
      svg: '<?xml version="1.1"?><svg width="10" height="10"/>',
    },
    {
      name: "a non-SVG namespace",
      svg: '<svg xmlns="urn:example:unsafe" width="10" height="10"/>',
    },
    {
      name: "a nested foreign namespace",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><g xmlns="urn:example:unsafe"/></svg>',
    },
    {
      name: "an unbound namespaced attribute",
      svg: '<svg width="10" height="10" xlink:href="https://example.test/a.svg"/>',
    },
    {
      name: "a child namespace declaration",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><g xmlns="http://www.w3.org/2000/svg"/></svg>',
    },
  ])("rejects unsafe XML form: $name", ({ svg }) => {
    expect(() => renderEmailDesignLogoSvg(svg)).toThrow(DomainError);
  });

  it.each([
    ["no size and no viewBox", '<svg><path d="M0 0L1 1"/></svg>'],
    ["width without height or viewBox", '<svg width="20"><path d="M0 0L1 1"/></svg>'],
    ["height without width or viewBox", '<svg height="20"><path d="M0 0L1 1"/></svg>'],
    ["zero root width", '<svg width="0" height="20"/>'],
    ["percentage root height", '<svg width="20" height="100%"/>'],
    ["root width over the limit", '<svg width="4097" height="20"/>'],
    ["excessive output aspect ratio", '<svg width="210" height="10"/>'],
    ["empty viewBox", '<svg viewBox="" />'],
    ["viewBox with too few values", '<svg viewBox="0 0 10"/>'],
    ["viewBox with extra values", '<svg viewBox="0 0 10 10 1"/>'],
    ["viewBox with invalid coordinates", '<svg viewBox="zero 0 10 10"/>'],
    ["zero viewBox width", '<svg viewBox="0 0 0 10"/>'],
    ["tiny viewBox height", '<svg viewBox="0 0 10 0.0001"/>'],
    ["outsize viewBox coordinate", '<svg viewBox="1000001 0 10 10"/>'],
    ["extreme viewBox aspect ratio", '<svg viewBox="0 0 1001 10"/>'],
    [
      "unsupported preserveAspectRatio",
      '<svg width="20" height="20" preserveAspectRatio="defer xMidYMid"/>',
    ],
  ])("rejects invalid viewport sizing: %s", (_name, root) => {
    expect(() => renderEmailDesignLogoSvg(root)).toThrow(DomainError);
  });

  it.each([
    { name: "path data without a move command", svg: pathSvg('d="L0 0"') },
    { name: "path data with an unsupported character", svg: pathSvg('d="M0 @0"') },
    {
      name: "path data over the byte limit",
      svg: pathSvg('d="' + "M0 0 " + "1 ".repeat(8_200) + '"'),
    },
    { name: "points without enough values", svg: polylineSvg('points="0 0"') },
    { name: "points with an odd number of values", svg: polylineSvg('points="0 0 1 1 2"') },
    {
      name: "points with too many coordinates",
      svg: polylineSvg('points="' + "0 ".repeat(4_097) + '"'),
    },
    { name: "points with an unsupported coordinate", svg: polylineSvg('points="0 0 nope 1"') },
    { name: "points outside the coordinate bound", svg: polylineSvg('points="0 0 1000001 1"') },
    { name: "points over the byte limit", svg: polylineSvg('points="' + "0 ".repeat(8_193) + '"') },
    { name: "an invalid identifier", svg: shapeSvg('id="1bad"') },
    { name: "a percentage geometry length", svg: rectSvg('x="20%"') },
    { name: "a geometry length outside the bound", svg: rectSvg('x="1000001"') },
    { name: "a zero child width", svg: rectSvg('width="0"') },
    { name: "an unsupported fill color", svg: shapeSvg('fill="hotpink"') },
    { name: "an invalid hex fill", svg: shapeSvg('fill="#12345"') },
    { name: "a gradient URL in stop color", svg: stopSvg('stop-color="url(#paint)"') },
    {
      name: "an external clip URL",
      svg: shapeSvg('clip-path="url(https://example.test/c.svg#clip)"'),
    },
    { name: "an invalid transform function", svg: shapeSvg('transform="matrixx(1 0 0 1 0 0)"') },
    { name: "a transform with no numeric values", svg: shapeSvg('transform="translate(e)"') },
    {
      name: "a transform with too many values",
      svg: shapeSvg('transform="' + "translate(1 2)".repeat(13) + '"'),
    },
    {
      name: "a transform with an unbounded value",
      svg: shapeSvg('transform="translate(100001 0)"'),
    },
    { name: "an invalid fill rule", svg: shapeSvg('fill-rule="winding"') },
    { name: "an invalid clip rule", svg: shapeSvg('clip-rule="winding"') },
    { name: "an invalid line cap", svg: shapeSvg('stroke-linecap="triangle"') },
    { name: "an invalid line join", svg: shapeSvg('stroke-linejoin="sharp"') },
    { name: "a negative stroke width", svg: shapeSvg('stroke-width="-1"') },
    { name: "an excessive stroke miter limit", svg: shapeSvg('stroke-miterlimit="513"') },
    { name: "an excessive stroke dash offset", svg: shapeSvg('stroke-dashoffset="513"') },
    { name: "a negative dash array", svg: shapeSvg('stroke-dasharray="-1 2"') },
    {
      name: "an excessive dash array",
      svg: shapeSvg('stroke-dasharray="' + "1 ".repeat(33) + '"'),
    },
    { name: "an invalid opacity", svg: shapeSvg('opacity="opaque"') },
    { name: "an opacity below zero", svg: shapeSvg('fill-opacity="-0.1"') },
    { name: "an opacity above one", svg: shapeSvg('stroke-opacity="1.1"') },
    { name: "an invalid stop opacity", svg: stopSvg('stop-opacity="opaque"') },
    { name: "an invalid gradient offset", svg: stopSvg('offset="1.1"') },
    { name: "a percentage gradient offset above one hundred", svg: stopSvg('offset="101%"') },
  ])("rejects invalid attributes: $name", ({ svg }) => {
    expect(() => renderEmailDesignLogoSvg(svg)).toThrow(DomainError);
  });

  it.each([
    ["gradientUnits", '<linearGradient id="g" gradientUnits="screen"/>'],
    ["spreadMethod", '<linearGradient id="g" spreadMethod="stretch"/>'],
    ["clipPathUnits", '<clipPath id="c" clipPathUnits="screen"/>'],
    ["maskUnits", '<mask id="m" maskUnits="screen"/>'],
    ["maskContentUnits", '<mask id="m" maskContentUnits="screen"/>'],
  ])("rejects unsupported definition units in %s", (_name, definition) => {
    const svg =
      '<svg width="20" height="20"><defs>' + definition + '</defs><path d="M0 0L10 10Z"/></svg>';
    expect(() => renderEmailDesignLogoSvg(svg)).toThrow(DomainError);
  });

  it.each([
    ["missing paint target", 'fill="url(#missing)"'],
    ["wrong paint target", 'fill="url(#shape)"'],
    ["missing clip target", 'clip-path="url(#missing)"'],
    ["wrong clip target", 'clip-path="url(#mask)"'],
    ["missing mask target", 'mask="url(#missing)"'],
    ["wrong mask target", 'mask="url(#clip)"'],
  ])("rejects dangling or mistyped local reference: %s", (_name, attribute) => {
    const target = attribute.includes("url(#shape)")
      ? '<path id="shape" d="M0 0L1 1"/>'
      : attribute.includes("url(#mask)")
        ? '<mask id="mask"><rect width="1" height="1"/></mask>'
        : attribute.includes("url(#clip)")
          ? '<clipPath id="clip"><rect width="1" height="1"/></clipPath>'
          : "";
    const svg =
      '<svg width="20" height="20"><defs>' +
      target +
      '</defs><rect width="10" height="10" ' +
      attribute +
      "/></svg>";
    expect(() => renderEmailDesignLogoSvg(svg)).toThrow(DomainError);
  });

  it("rejects byte size, attribute count, depth, and total path limits", () => {
    expect(() => renderEmailDesignLogoSvg("é".repeat(32_769))).toThrow(DomainError);
    const tooManyAttributes = Array.from(
      { length: 21 },
      (_, index) => "x" + String(index) + '="1"',
    ).join(" ");
    expect(() =>
      renderEmailDesignLogoSvg('<svg width="20" height="20" ' + tooManyAttributes + "/>"),
    ).toThrow(DomainError);
    const deep = "<g>".repeat(12) + '<path d="M0 0L1 1"/>' + "</g>".repeat(12);
    expect(() =>
      renderEmailDesignLogoSvg('<svg width="20" height="20">' + deep + "</svg>"),
    ).toThrow(DomainError);
    const longPath = "M0 0 " + "L1 1 ".repeat(1_999);
    const manyPaths = '<path d="' + longPath + '"/>'.repeat(4);
    expect(() =>
      renderEmailDesignLogoSvg('<svg width="20" height="20">' + manyPaths + "</svg>"),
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
