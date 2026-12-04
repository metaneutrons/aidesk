import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Resvg } from "@resvg/resvg-js";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { z } from "zod";
import { permits, type Principal } from "../domain/permissions";
import { managesProject } from "./archive";
import { db } from "./db";
import { audit, emailDesignLogos, projects } from "./db/schema";
import { DomainError } from "./errors";

export const MAX_EMAIL_DESIGN_LOGO_SVG_BYTES = 64 * 1024;
export const MAX_EMAIL_DESIGN_LOGO_PNG_BYTES = 2 * 1024 * 1024;
const MAX_RENDER_SIDE = 512;
const MAX_SVG_NODES = 250;
const MAX_SVG_DEPTH = 12;
const MAX_ATTRIBUTES_PER_NODE = 20;
const MAX_PATH_COMMANDS = 2_000;
const MAX_TOTAL_PATH_COMMANDS = 6_000;
const MAX_PATH_DATA_LENGTH = 16_384;
const MAX_POINTS_LENGTH = 16_384;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const uuid = z.uuid();

export const emailDesignLogoInput = z
  .object({
    svg: z.string().min(1).max(MAX_EMAIL_DESIGN_LOGO_SVG_BYTES),
  })
  .strict();

export const emailDesignLogoResponse = z
  .object({
    id: z.uuid(),
    preview: z
      .string()
      .max(Math.ceil((MAX_EMAIL_DESIGN_LOGO_PNG_BYTES * 4) / 3) + 32)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

export interface RenderedEmailDesignLogo {
  readonly png: Buffer;
  readonly preview: string;
  readonly colors: readonly string[];
}

interface SafeNode {
  name: string;
  attributes: Record<string, string>;
  children: SafeNode[];
}

interface Reference {
  id: string;
  kind: "paint" | "clipPath" | "mask";
}

const rasterHashes = new WeakMap<Buffer, string>();
const namedColorHex: Record<string, string | null> = {
  aqua: "#00ffff",
  black: "#000000",
  blue: "#0000ff",
  fuchsia: "#ff00ff",
  gray: "#808080",
  green: "#008000",
  lime: "#00ff00",
  maroon: "#800000",
  navy: "#000080",
  olive: "#808000",
  orange: "#ffa500",
  purple: "#800080",
  red: "#ff0000",
  silver: "#c0c0c0",
  teal: "#008080",
  transparent: null,
  white: "#ffffff",
  yellow: "#ffff00",
};
const namedColors = new Set(Object.keys(namedColorHex));
const colorHex = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const numberText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const lengthText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:px)?$/;
const pathAlphabet = /^[MmZzLlHhVvCcSsQqTtAa0-9eE+.,\-\s]+$/;
const transformText =
  /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\(\s*[+\-\d.eE,\s]+\)\s*)+$/;
const localUrl = /^url\(#([A-Za-z_][A-Za-z0-9_.-]{0,63})\)$/;
const validId = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const commonPaintAttributes = [
  "fill",
  "fill-rule",
  "clip-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "transform",
  "clip-path",
  "mask",
  "color",
] as const;
const shapeChildren = new Set([
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
]);
const childrenByElement: Record<string, ReadonlySet<string>> = {
  svg: new Set([...shapeChildren, "defs"]),
  g: new Set([...shapeChildren, "defs"]),
  defs: new Set(["linearGradient", "radialGradient", "clipPath", "mask"]),
  linearGradient: new Set(["stop"]),
  radialGradient: new Set(["stop"]),
  clipPath: shapeChildren,
  mask: shapeChildren,
  path: new Set(),
  rect: new Set(),
  circle: new Set(),
  ellipse: new Set(),
  line: new Set(),
  polyline: new Set(),
  polygon: new Set(),
  stop: new Set(),
};

const attributesByElement: Record<string, ReadonlySet<string>> = {
  svg: new Set([
    "id",
    "width",
    "height",
    "viewBox",
    "preserveAspectRatio",
    ...commonPaintAttributes,
  ]),
  g: new Set(["id", ...commonPaintAttributes]),
  defs: new Set(["id"]),
  path: new Set(["id", "d", ...commonPaintAttributes]),
  rect: new Set(["id", "x", "y", "width", "height", "rx", "ry", ...commonPaintAttributes]),
  circle: new Set(["id", "cx", "cy", "r", ...commonPaintAttributes]),
  ellipse: new Set(["id", "cx", "cy", "rx", "ry", ...commonPaintAttributes]),
  line: new Set(["id", "x1", "y1", "x2", "y2", ...commonPaintAttributes]),
  polyline: new Set(["id", "points", ...commonPaintAttributes]),
  polygon: new Set(["id", "points", ...commonPaintAttributes]),
  linearGradient: new Set([
    "id",
    "x1",
    "y1",
    "x2",
    "y2",
    "gradientUnits",
    "gradientTransform",
    "spreadMethod",
  ]),
  radialGradient: new Set([
    "id",
    "cx",
    "cy",
    "r",
    "fx",
    "fy",
    "fr",
    "gradientUnits",
    "gradientTransform",
    "spreadMethod",
  ]),
  stop: new Set(["id", "offset", "stop-color", "stop-opacity"]),
  clipPath: new Set(["id", "clipPathUnits", "transform"]),
  mask: new Set(["id", "x", "y", "width", "height", "maskUnits", "maskContentUnits", "transform"]),
};

function invalidInput(): never {
  throw new DomainError("invalid_input", 400);
}

function tooLarge(): never {
  throw new DomainError("attachment_too_large", 413);
}

function finiteNumber(value: string, allowPx = false): number {
  const source = allowPx && value.endsWith("px") ? value.slice(0, -2) : value;
  if (!numberText.test(source)) return invalidInput();
  const number = Number(source);
  if (!Number.isFinite(number)) return invalidInput();
  return number;
}

function numericList(value: string, allowPx = false): number[] {
  const parts = value.trim().split(/[\s,]+/);
  if (parts.length === 0 || parts.some((part) => part.length === 0)) return invalidInput();
  return parts.map((part) => finiteNumber(part, allowPx));
}

function safeLength(value: string, { positive = false } = {}): number {
  if (!lengthText.test(value)) return invalidInput();
  const number = finiteNumber(value, true);
  if (Math.abs(number) > 1_000_000 || (positive && number <= 0)) return invalidInput();
  return number;
}

function escaped(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

function canonicalHex(value: string): string | null {
  if (!colorHex.test(value)) return null;
  const hex = value.slice(1).toLowerCase();
  if (hex.length === 3) return "#" + hex.replace(/([0-9a-f])/g, "$1$1");
  if (hex.length === 4 || hex.length === 8) return null;
  if (hex.length === 6) return "#" + hex;
  return null;
}

function paletteHex(value: string): string | null {
  return canonicalHex(value) ?? namedColorHex[value.toLowerCase()] ?? null;
}

function safeColor(value: string, references: Reference[], kind: "paint" | null): void {
  if (value === "none" || value === "currentColor" || namedColors.has(value.toLowerCase())) return;
  if (colorHex.test(value)) return;
  const match = kind ? localUrl.exec(value) : null;
  const referenceId = match?.[1];
  if (kind && referenceId !== undefined) {
    references.push({ id: referenceId, kind });
    return;
  }
  invalidInput();
}

function safeTransform(value: string): void {
  if (!transformText.test(value)) return invalidInput();
  const numbers = value.match(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g) ?? [];
  if (numbers.length === 0 || numbers.length > 24) return invalidInput();
  if (numbers.some((part) => !Number.isFinite(Number(part)) || Math.abs(Number(part)) > 100_000))
    return invalidInput();
}

function safeAttribute(
  element: string,
  name: string,
  value: string,
  ids: Map<string, string>,
  references: Reference[],
  colors: Set<string>,
): void {
  if (value.length > (name === "d" || name === "points" ? MAX_PATH_DATA_LENGTH : 2_048))
    return tooLarge();
  if (name === "id") {
    if (!validId.test(value) || ids.has(value)) return invalidInput();
    ids.set(value, element);
    return;
  }
  if (name === "d") {
    if (element !== "path" || !pathAlphabet.test(value) || !/^\s*[Mm]/.test(value))
      return invalidInput();
    const commands = value.match(/[MmZzLlHhVvCcSsQqTtAa]/g) ?? [];
    if (commands.length > MAX_PATH_COMMANDS) return tooLarge();
    return;
  }
  if (name === "points") {
    if (value.length > MAX_POINTS_LENGTH) return tooLarge();
    const numbers = numericList(value);
    if (numbers.length < 4 || numbers.length % 2 !== 0 || numbers.length > 4_096)
      return invalidInput();
    if (numbers.some((number) => Math.abs(number) > 1_000_000)) return invalidInput();
    return;
  }
  if (name === "viewBox") {
    if (element !== "svg") return invalidInput();
    const [x = Number.NaN, y = Number.NaN, width = Number.NaN, height = Number.NaN, ...rest] =
      numericList(value);
    if (
      rest.length !== 0 ||
      ![x, y, width, height].every(Number.isFinite) ||
      Math.abs(x) > 1_000_000 ||
      Math.abs(y) > 1_000_000 ||
      width <= 0 ||
      height <= 0 ||
      width < 0.001 ||
      height < 0.001 ||
      width > 1_000_000 ||
      height > 1_000_000 ||
      width / height > 100 ||
      height / width > 100
    )
      return invalidInput();
    return;
  }
  if (name === "preserveAspectRatio") {
    if (!/^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max)(?:\s+(?:meet|slice))?)$/.test(value))
      return invalidInput();
    return;
  }
  if (name === "width" || name === "height") {
    const dimension = safeLength(value, { positive: true });
    if (element === "svg" && dimension > 4_096) return invalidInput();
    return;
  }
  if (
    ["x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr"].includes(name)
  ) {
    safeLength(value);
    return;
  }
  if (name === "fill" || name === "stroke") {
    safeColor(value, references, "paint");
    const hex = paletteHex(value);
    if (hex) colors.add(hex);
    return;
  }
  if (name === "stop-color" || name === "color") {
    safeColor(value, references, null);
    const hex = paletteHex(value);
    if (hex) colors.add(hex);
    return;
  }
  if (name === "clip-path" || name === "mask") {
    if (value === "none") return;
    const match = localUrl.exec(value);
    const referenceId = match?.[1];
    if (referenceId === undefined) return invalidInput();
    references.push({ id: referenceId, kind: name === "mask" ? "mask" : "clipPath" });
    return;
  }
  if (name === "transform" || name === "gradientTransform") {
    safeTransform(value);
    return;
  }
  if (name === "fill-rule" || name === "clip-rule") {
    if (value !== "nonzero" && value !== "evenodd") return invalidInput();
    return;
  }
  if (name === "stroke-linecap") {
    if (!["butt", "round", "square"].includes(value)) return invalidInput();
    return;
  }
  if (name === "stroke-linejoin") {
    if (!["miter", "round", "bevel"].includes(value)) return invalidInput();
    return;
  }
  if (name === "stroke-width" || name === "stroke-miterlimit" || name === "stroke-dashoffset") {
    const number = safeLength(value);
    if (Math.abs(number) > 512 || (name !== "stroke-dashoffset" && number < 0))
      return invalidInput();
    return;
  }
  if (name === "stroke-dasharray") {
    if (value === "none") return;
    const values = numericList(value, true);
    if (values.length > 32 || values.some((number) => number < 0 || number > 512))
      return invalidInput();
    return;
  }
  if (
    name === "opacity" ||
    name === "fill-opacity" ||
    name === "stroke-opacity" ||
    name === "stop-opacity"
  ) {
    const number = finiteNumber(value);
    if (number < 0 || number > 1) return invalidInput();
    return;
  }
  if (name === "offset") {
    const percent = value.endsWith("%");
    const source = percent ? value.slice(0, -1) : value;
    const number = finiteNumber(source);
    if (number < 0 || number > (percent ? 100 : 1)) return invalidInput();
    return;
  }
  if (name === "gradientUnits" || name === "clipPathUnits" || name === "maskUnits") {
    if (value !== "objectBoundingBox" && value !== "userSpaceOnUse") return invalidInput();
    return;
  }
  if (name === "maskContentUnits") {
    if (value !== "objectBoundingBox" && value !== "userSpaceOnUse") return invalidInput();
    return;
  }
  if (name === "spreadMethod") {
    if (!["pad", "reflect", "repeat"].includes(value)) return invalidInput();
    return;
  }
  invalidInput();
}

function attributesOf(
  tag: SaxesTagNS,
  isRoot: boolean,
  ids: Map<string, string>,
  references: Reference[],
  colors: Set<string>,
): Record<string, string> {
  const allowed = attributesByElement[tag.local];
  if (!allowed) return invalidInput();
  const attributes: Record<string, string> = {};
  const entries = Object.entries(tag.attributes);
  if (entries.length > MAX_ATTRIBUTES_PER_NODE) return tooLarge();
  for (const [name, attribute] of entries) {
    if (name === "xmlns" && attribute.uri === XMLNS_NAMESPACE) {
      if (!isRoot || attribute.value !== SVG_NAMESPACE) return invalidInput();
      continue;
    }
    if (attribute.prefix !== "" || attribute.uri !== "" || !allowed.has(name))
      return invalidInput();
    safeAttribute(tag.local, name, attribute.value, ids, references, colors);
    attributes[name] = attribute.value;
  }
  return attributes;
}

function parseSvg(svg: string): {
  root: SafeNode;
  width: number;
  height: number;
  viewBox: string;
  preserveAspectRatio: string;
  colors: string[];
} {
  if (Buffer.byteLength(svg, "utf8") > MAX_EMAIL_DESIGN_LOGO_SVG_BYTES) return tooLarge();
  // The supported subset needs no entities, and rejecting them also excludes
  // DTD-defined expansion before the XML parser sees any of it.
  if (svg.includes("&")) return invalidInput();

  const parser = new SaxesParser({ xmlns: true, position: false });
  const stack: SafeNode[] = [];
  const ids = new Map<string, string>();
  const references: Reference[] = [];
  const colors = new Set<string>();
  let root: SafeNode | undefined;
  let rootNamespace: string | undefined;
  let nodes = 0;
  let pathCommands = 0;

  parser.on("error", () => invalidInput());
  parser.on("doctype", () => invalidInput());
  parser.on("processinginstruction", () => invalidInput());
  parser.on("comment", () => invalidInput());
  parser.on("cdata", () => invalidInput());
  parser.on("xmldecl", (declaration) => {
    if (
      declaration.version !== "1.0" ||
      (declaration.encoding !== undefined &&
        declaration.encoding.toLowerCase() !== "utf-8" &&
        declaration.encoding.toLowerCase() !== "utf8")
    )
      invalidInput();
  });
  parser.on("text", (text) => {
    if (text.trim() !== "") invalidInput();
  });
  parser.on("opentag", (tag) => {
    const name = tag.local;
    const isRoot = stack.length === 0;
    if (!attributesByElement[name]) invalidInput();
    if (isRoot) {
      if (name !== "svg" || (tag.uri !== "" && tag.uri !== SVG_NAMESPACE)) invalidInput();
      rootNamespace = tag.uri;
    } else {
      if (tag.uri !== rootNamespace) invalidInput();
      const parent = stack.at(-1);
      if (!parent || !childrenByElement[parent.name]?.has(name)) invalidInput();
    }
    nodes += 1;
    if (nodes > MAX_SVG_NODES || stack.length + 1 > MAX_SVG_DEPTH) return tooLarge();
    const attributes = attributesOf(tag, isRoot, ids, references, colors);
    if (attributes.d !== undefined) {
      const commands = attributes.d.match(/[MmZzLlHhVvCcSsQqTtAa]/g)?.length ?? 0;
      pathCommands += commands;
      if (pathCommands > MAX_TOTAL_PATH_COMMANDS) return tooLarge();
    }
    const node: SafeNode = { name, attributes, children: [] };
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else {
      if (root) invalidInput();
      root = node;
    }
    stack.push(node);
  });
  parser.on("closetag", () => {
    stack.pop();
  });

  try {
    parser.write(svg).close();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    invalidInput();
  }
  if (!root || stack.length !== 0) return invalidInput();

  for (const reference of references) {
    const target = ids.get(reference.id);
    const kind = reference.kind;
    if (
      !target ||
      (kind === "clipPath" && target !== "clipPath") ||
      (kind === "mask" && target !== "mask") ||
      (kind === "paint" && target !== "linearGradient" && target !== "radialGradient")
    )
      return invalidInput();
  }
  const checkDefinitions = (node: SafeNode, insideRestrictedDefinition = false): void => {
    const inside = insideRestrictedDefinition || node.name === "clipPath" || node.name === "mask";
    if (
      inside &&
      (node.attributes["clip-path"] !== undefined || node.attributes.mask !== undefined)
    )
      invalidInput();
    for (const child of node.children) checkDefinitions(child, inside);
  };
  checkDefinitions(root);

  const rawViewBox = root.attributes.viewBox;
  const viewBox = rawViewBox === undefined ? null : numericList(rawViewBox);
  const viewWidth = viewBox?.[2];
  const viewHeight = viewBox?.[3];
  if (viewBox && (viewBox.length !== 4 || viewWidth === undefined || viewHeight === undefined))
    return invalidInput();
  const explicitWidth =
    root.attributes.width === undefined
      ? undefined
      : safeLength(root.attributes.width, { positive: true });
  const explicitHeight =
    root.attributes.height === undefined
      ? undefined
      : safeLength(root.attributes.height, { positive: true });
  if (explicitWidth === undefined && explicitHeight === undefined && (!viewWidth || !viewHeight))
    return invalidInput();
  if ((explicitWidth === undefined && !viewWidth) || (explicitHeight === undefined && !viewHeight))
    return invalidInput();
  let width: number;
  let height: number;
  if (explicitWidth === undefined && explicitHeight === undefined) {
    if (viewWidth === undefined || viewHeight === undefined) return invalidInput();
    width = viewWidth;
    height = viewHeight;
  } else if (explicitWidth === undefined) {
    if (viewWidth === undefined || viewHeight === undefined || explicitHeight === undefined)
      return invalidInput();
    width = (explicitHeight * viewWidth) / viewHeight;
    height = explicitHeight;
  } else if (explicitHeight === undefined) {
    if (viewWidth === undefined || viewHeight === undefined) return invalidInput();
    width = explicitWidth;
    height = (explicitWidth * viewHeight) / viewWidth;
  } else {
    width = explicitWidth;
    height = explicitHeight;
  }
  if (
    width <= 0 ||
    height <= 0 ||
    width < 1 ||
    height < 1 ||
    width > 4_096 ||
    height > 4_096 ||
    width / height > 20 ||
    height / width > 20
  )
    return invalidInput();
  const finalViewBox = viewBox ?? [0, 0, width, height];
  const preserveAspectRatio = root.attributes.preserveAspectRatio ?? "xMidYMid meet";
  root.attributes = Object.fromEntries(
    Object.entries(root.attributes).filter(
      ([name]) =>
        name !== "width" &&
        name !== "height" &&
        name !== "viewBox" &&
        name !== "preserveAspectRatio",
    ),
  );
  const palette = [...colors].slice(0, 8);
  return {
    root,
    width,
    height,
    viewBox: finalViewBox.join(" "),
    preserveAspectRatio,
    colors: palette,
  };
}

function serializeNode(node: SafeNode): string {
  const attributes = Object.entries(node.attributes)
    .map(([name, value]) => " " + name + '="' + escaped(value) + '"')
    .join("");
  if (node.children.length === 0) return "<" + node.name + attributes + "/>";
  return (
    "<" +
    node.name +
    attributes +
    ">" +
    node.children.map(serializeNode).join("") +
    "</" +
    node.name +
    ">"
  );
}

function dataUrl(png: Buffer): string {
  return "data:image/png;base64," + png.toString("base64");
}

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isRenderedEmailDesignLogo(value: unknown): value is RenderedEmailDesignLogo {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { png?: unknown; preview?: unknown; colors?: unknown };
  const colors = candidate.colors;
  return (
    Buffer.isBuffer(candidate.png) &&
    typeof candidate.preview === "string" &&
    Array.isArray(colors) &&
    colors.every((color: unknown) => typeof color === "string")
  );
}

function checkRenderedPng(png: Buffer, expectedHash?: string): Buffer {
  if (
    !Buffer.isBuffer(png) ||
    png.length < 33 ||
    png.length > MAX_EMAIL_DESIGN_LOGO_PNG_BYTES ||
    !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  )
    return invalidInput();
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (
    width < 1 ||
    height < 1 ||
    width > MAX_RENDER_SIDE ||
    height > MAX_RENDER_SIDE ||
    width * height > MAX_RENDER_SIDE * MAX_RENDER_SIDE
  )
    return invalidInput();
  const copy = Buffer.from(png);
  if (expectedHash && hash(copy) !== expectedHash) return invalidInput();
  return copy;
}

// XML is reduced to a static SVG subset, then rasterized here. Callers receive
// a PNG and an optional color palette; original markup is never retained.
export function renderEmailDesignLogoSvg(svg: string): RenderedEmailDesignLogo {
  const input = emailDesignLogoInput.parse({ svg });
  const parsed = parseSvg(input.svg);
  const scale = Math.min(MAX_RENDER_SIDE / parsed.width, MAX_RENDER_SIDE / parsed.height);
  const safeSvg =
    '<svg xmlns="' +
    SVG_NAMESPACE +
    '" width="' +
    String(parsed.width) +
    'px" height="' +
    String(parsed.height) +
    'px" viewBox="' +
    parsed.viewBox +
    '" preserveAspectRatio="' +
    parsed.preserveAspectRatio +
    '"' +
    Object.entries(parsed.root.attributes)
      .map(([name, value]) => " " + name + '="' + escaped(value) + '"')
      .join("") +
    ">" +
    parsed.root.children.map(serializeNode).join("") +
    "</svg>";

  let png: Buffer;
  try {
    const rendered = new Resvg(safeSvg, {
      fitTo: { mode: "zoom", value: scale },
      font: { loadSystemFonts: false },
      logLevel: "off",
    }).render();
    if (
      rendered.width > MAX_RENDER_SIDE ||
      rendered.height > MAX_RENDER_SIDE ||
      rendered.width * rendered.height > MAX_RENDER_SIDE * MAX_RENDER_SIDE
    )
      return invalidInput();
    png = rendered.asPng();
  } catch {
    return invalidInput();
  }
  png = checkRenderedPng(png);
  rasterHashes.set(png, hash(png));
  return Object.freeze({ png, preview: dataUrl(png), colors: Object.freeze(parsed.colors) });
}

async function assertWritableProject(principal: Principal, projectId: string): Promise<void> {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
  const [project] = await db()
    .select({ archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new DomainError("not_found", 404);

  // Archived principals lose mutating grants during identification. Check the
  // live rights as a fallback so an authorized manager gets the archive
  // refusal, while an unrelated user still sees only not-found.
  let canManage = permits(principal, projectId, "project.manage");
  if (!canManage) canManage = await managesProject(principal, projectId);
  if (!canManage) throw new DomainError("not_found", 404);
  if (project.archivedAt) throw new DomainError("project_archived", 409);
}

export async function saveEmailDesignLogo(
  principal: Principal,
  rawProjectId: string,
  input: unknown,
): Promise<z.infer<typeof emailDesignLogoResponse>> {
  const projectId = uuid.parse(rawProjectId);
  await assertWritableProject(principal, projectId);
  const { svg } = emailDesignLogoInput.parse(input);
  return saveRenderedEmailDesignLogo(principal, projectId, renderEmailDesignLogoSvg(svg));
}

export async function saveRenderedEmailDesignLogo(
  principal: Principal,
  rawProjectId: string,
  renderedValue: unknown,
): Promise<z.infer<typeof emailDesignLogoResponse>> {
  const projectId = uuid.parse(rawProjectId);
  await assertWritableProject(principal, projectId);
  if (!isRenderedEmailDesignLogo(renderedValue)) return invalidInput();
  const rendered = renderedValue;
  const expectedHash = rasterHashes.get(rendered.png);
  if (!expectedHash) return invalidInput();
  if (rendered.colors.length > 8 || rendered.colors.some((color) => !/^#[0-9a-f]{6}$/.test(color)))
    return invalidInput();
  const png = checkRenderedPng(rendered.png, expectedHash);
  const digest = hash(png);
  return db().transaction(async (tx) => {
    const [project] = await tx
      .select({ archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("update");
    if (!project) throw new DomainError("not_found", 404);
    if (project.archivedAt) throw new DomainError("project_archived", 409);

    const [created] = await tx
      .insert(emailDesignLogos)
      .values({
        projectId,
        digest,
        png,
        bytes: png.length,
        colors: [...rendered.colors],
        createdBy: principal.id,
      })
      .onConflictDoNothing({
        target: [emailDesignLogos.projectId, emailDesignLogos.digest],
      })
      .returning({ id: emailDesignLogos.id });
    const [existing] =
      created === undefined
        ? await tx
            .select({ id: emailDesignLogos.id })
            .from(emailDesignLogos)
            .where(
              and(eq(emailDesignLogos.projectId, projectId), eq(emailDesignLogos.digest, digest)),
            )
            .limit(1)
        : [];
    const id = created?.id ?? existing?.id;
    if (!id) throw new DomainError("conflict", 409);

    await tx.insert(audit).values({
      projectId,
      actorId: principal.id,
      action: "design.logo_save",
      targetId: id,
      detail: { bytes: png.length, sha256: digest },
    });
    return emailDesignLogoResponse.parse({ id, preview: dataUrl(png) });
  });
}

export async function getEmailDesignLogo(
  rawProjectId: string,
  rawId: string,
): Promise<{ png: Buffer; colors: string[] }> {
  const projectId = uuid.parse(rawProjectId);
  const id = uuid.parse(rawId);
  const [row] = await db()
    .select({ png: emailDesignLogos.png, colors: emailDesignLogos.colors })
    .from(emailDesignLogos)
    .where(and(eq(emailDesignLogos.projectId, projectId), eq(emailDesignLogos.id, id)))
    .limit(1);
  if (!row) throw new DomainError("not_found", 404);
  return { png: Buffer.from(row.png), colors: row.colors };
}
