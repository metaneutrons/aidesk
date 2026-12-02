import { describe, expect, it } from "vitest";
import { checkProtected, numbersOf } from "../src/domain/translation";

describe("translation date protection", () => {
  it("matches recognized English and German dates by calendar date", () => {
    const equivalents: [string, string][] = [
      ["Deadline 03.02.2026", "Deadline 3 February 2026"],
      ["Deadline 2026-02-03", "Deadline February 3, 2026"],
      ["Deadline 31/01/2026", "Deadline January 31, 2026"],
      ["Deadline 3. März", "Deadline March 3"],
    ];

    for (const [source, translated] of equivalents) {
      expect(numbersOf(source), `${source} → ${translated}`).toEqual(numbersOf(translated));
      expect(checkProtected(source, translated).ok, `${source} → ${translated}`).toBe(true);
    }
  });

  it("rejects recognized dates that were removed or changed", () => {
    expect(checkProtected("Deadline 2026-02-03", "Deadline tomorrow")).toMatchObject({
      ok: false,
      numbersMissing: ["date:2026-02-03"],
      numbersAdded: [],
    });
    expect(checkProtected("Deadline 3 February 2026", "Deadline 4 February 2026")).toMatchObject({
      ok: false,
      numbersMissing: ["date:2026-02-03"],
      numbersAdded: ["date:2026-02-04"],
    });
    expect(checkProtected("Deadline 3 February 2026", "Deadline 3 February 2025").ok).toBe(false);
  });

  it("preserves ambiguous slash date order and ignores leading zeroes", () => {
    const ambiguous = "Deadline 03/04/2026";
    expect(numbersOf(ambiguous)).toEqual(["date:ambiguous:3/4/2026"]);
    expect(numbersOf(ambiguous)).toEqual(numbersOf("Deadline 3/4/2026"));
    expect(numbersOf(ambiguous)).not.toEqual(numbersOf("Deadline 04/03/2026"));
    expect(checkProtected(ambiguous, "Deadline 04/03/2026").ok).toBe(false);
    expect(checkProtected(ambiguous, "Deadline 4 March 2026").ok).toBe(false);
  });

  it("keeps invalid dates in the conservative digit check", () => {
    expect(numbersOf("Deadline 31 February 2026")).toEqual(["2026", "31"]);
    expect(checkProtected("Deadline 31 February 2026", "Deadline 30 February 2026").ok).toBe(false);
  });
});
