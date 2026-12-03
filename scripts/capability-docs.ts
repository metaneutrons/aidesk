import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { capabilities } from "../src/domain/capabilities";
import { routes } from "../src/server/api/routes";

const file = "docs/capabilities.md";
const contents = readFileSync(file, "utf8");
const lines = contents.split("\n");
const headerIndex = lines.findIndex((line) => line.startsWith("| Capability "));
if (headerIndex < 0 || !lines[headerIndex + 1]?.startsWith("| ---"))
  throw new Error(`${file} has no capability table`);

const tableLines = lines.slice(headerIndex + 2).filter((line) => line.startsWith("| "));
const rows = new Map(
  tableLines.map((line) => {
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== 5) throw new Error(`Malformed capability row: ${cells[0] ?? line}`);
    return [cells[0] ?? "", cells];
  }),
);
const capabilityIds = Object.keys(capabilities);
for (const id of capabilityIds)
  if (!rows.has(id)) throw new Error(`Add an editorial row for ${id} to ${file}`);
for (const id of rows.keys())
  if (!(id in capabilities)) throw new Error(`Remove undeclared capability ${id} from ${file}`);
const routeById = new Map(routes.map((route) => [route.id, route]));
const pathForDocs = (path: string) => path.replace(/\{\w+\}/g, ":id");
const generatedRows = [...rows].map(([id, row]) => {
  const binding = capabilities[id as keyof typeof capabilities].ui;
  const uiLabel = row[1] ?? "";
  if (
    binding &&
    (!existsSync(binding) || /^(planned|not offered|api only|device client only)/i.test(uiLabel))
  )
    throw new Error(`UI documentation for ${id} must describe its implemented scope in ${binding}`);
  const route = routeById.get(id);
  if (!route) return row;
  const [, ui, , oldMcp, difference] = row;
  const rest = `${route.method} ${pathForDocs(route.path)}`;
  const mcp =
    "tool" in route.mcp ? route.mcp.tool : "legacy" in route.mcp ? route.mcp.legacy : oldMcp;
  return [id, ui ?? "", rest, mcp ?? "Not offered", difference ?? ""];
});
for (const id of routeById.keys())
  if (!rows.has(id)) throw new Error(`Add an editorial row for route ${id} to ${file}`);

const table = [["Capability", "UI", "REST", "MCP", "Current difference"], ...generatedRows];
const previousWidths = lines[headerIndex]
  ?.split("|")
  .slice(1, -1)
  .map((cell) => Math.max(0, cell.length - 2));
const widths = table[0]?.map((_, index) =>
  Math.max(previousWidths?.[index] ?? 0, ...table.map((row) => row[index]?.length ?? 0)),
);
const header = table[0];
if (!header || !widths) throw new Error("The capability table is empty");
const formatted = [
  `| ${header.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ")} |`,
  `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`,
  ...table
    .slice(1)
    .map((row) => `| ${row.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ")} |`),
];
const prefix = lines.slice(0, headerIndex);
const suffix = lines.slice(headerIndex + 2 + tableLines.length);
writeFileSync(file, [...prefix, ...formatted, ...suffix].join("\n"));
