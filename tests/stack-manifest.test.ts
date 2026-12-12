import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
// config/stack.manifest names the files of an installation that come with a release. The image carries them, and the
// updater compares them with the directory of the installation and, if asked, writes them during an update. A file that
// compose.production.yaml mounts but the manifest leaves out would never reach an installation; an entry that names a
// file that is not there would stop the build of the image.
const root = new URL("../", import.meta.url);
const manifest = readFileSync(new URL("config/stack.manifest", root), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"))
  .map((line) => {
    const [kind = "", ...rest] = line.split(" ");
    return { kind, path: rest.join(" ") };
  });
const compose = readFileSync(new URL("compose.production.yaml", root), "utf8");
// The relative sources of the bind mounts, from the short syntax `- ./source:/target[:mode]`.
const sources = [...compose.matchAll(/^\s*- (\.\/[^:\s]*):\//gm)].map((found) =>
  (found[1] ?? "").replace(/^\.\//, "").replace(/\/$/, ""),
);
const covered = (source: string) =>
  manifest.some(
    (entry) =>
      entry.path === source || (entry.kind === "directory" && source.startsWith(`${entry.path}/`)),
  );

describe("config/stack.manifest", () => {
  it("has only file and directory entries with paths inside the installation", () => {
    expect(manifest.length).toBeGreaterThan(0);
    for (const entry of manifest) {
      expect(["file", "directory"]).toContain(entry.kind);
      expect(entry.path).not.toMatch(/^\/|(^|\/)\.\.(\/|$)/);
    }
  });

  it("names files and directories that exist as the kind it says", () => {
    for (const entry of manifest) {
      const url = new URL(entry.path, root);
      expect(existsSync(url), entry.path).toBe(true);
      expect(statSync(url).isDirectory(), entry.path).toBe(entry.kind === "directory");
    }
  });

  it("covers the Compose file and every relative bind source of it", () => {
    expect(manifest).toContainEqual({ kind: "file", path: "compose.production.yaml" });
    // The stack directory itself (the updater) is the installation, not a file of the release.
    const mounted = sources.filter((source) => source !== "" && source !== ".");
    expect(mounted.length).toBeGreaterThan(0);
    for (const source of mounted) expect(covered(source), source).toBe(true);
  });

  it("finds a bind source that the manifest leaves out", () => {
    expect(covered("config/keycloak/realm.json")).toBe(false);
    expect(covered("config/rspamd/local.d/options.inc")).toBe(true);
  });
});
