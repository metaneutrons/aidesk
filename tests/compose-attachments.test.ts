import { describe, it, expect } from "vitest";
import { composeFiles } from "../src/domain/compose-attachments";
import { decodeFiles } from "../src/server/compose-attachments";
const file = { filename: "../file.txt", base64: "YWJj", contentType: "text/plain" };
const rules = { maxBytes: 3, maxCount: 1 };
describe("composed attachments", () => {
  it("decodes a safe display name and enforces installation limits", () => {
    const [item] = decodeFiles([file], rules);
    expect(item?.filename).not.toContain("/");
    expect(item?.content).toEqual(Buffer.from("abc"));
    expect(() => decodeFiles([file, file], rules)).toThrow("attachment_count_exceeded");
    expect(() => decodeFiles([file], { ...rules, maxBytes: 2 })).toThrow("attachment_too_large");
    expect(() => decodeFiles([{ ...file, filename: "bad.exe" }], rules)).toThrow(
      "attachment_type_blocked",
    );
  });
  it("rejects malformed or empty bytes and excessive counts", () => {
    for (const base64 of ["", "not data"])
      expect(composeFiles.safeParse([{ ...file, base64 }]).success).toBe(false);
    expect(composeFiles.safeParse(Array(11).fill(file)).success).toBe(false);
  });
});
