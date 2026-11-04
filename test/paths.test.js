import { describe, expect, test } from "bun:test";
import {
  baseName,
  childPath,
  keyFor,
  normalizePath,
  parentPath,
  pathFromKey,
  requirePath,
  XfmError,
} from "../src/paths.js";

describe("normalizePath", () => {
  test("canonicalises separators and empty segments", () => {
    expect(normalizePath("").path).toBe("");
    expect(normalizePath("/").path).toBe("");
    expect(normalizePath("/a//b/").path).toBe("a/b");
    expect(normalizePath("a\\b").path).toBe("a/b");
    expect(normalizePath("./a/./b").path).toBe("a/b");
  });

  test("rejects traversal and control characters", () => {
    expect(() => normalizePath("../etc")).toThrow(XfmError);
    expect(() => normalizePath("a/../../b")).toThrow(XfmError);
    expect(() => normalizePath("a/\u0000b")).toThrow(XfmError);
  });

  test("rejects overlong segments", () => {
    expect(() => normalizePath("a".repeat(256))).toThrow(XfmError);
  });

  test("requirePath rejects the root", () => {
    expect(() => requirePath("/")).toThrow(XfmError);
    expect(requirePath("/a/b")).toBe("a/b");
  });
});

describe("path helpers", () => {
  test("baseName / parentPath", () => {
    expect(baseName("a/b/c.txt")).toBe("c.txt");
    expect(baseName("a/b/")).toBe("b");
    expect(parentPath("a/b/c.txt")).toBe("a/b");
    expect(parentPath("c.txt")).toBe("");
  });

  test("childPath rejects separators", () => {
    expect(childPath("a", "b")).toBe("a/b");
    expect(() => childPath("a", "b/c")).toThrow(XfmError);
    expect(() => childPath("a", "..")).toThrow(XfmError);
  });

  test("S3 keys stay under the root", () => {
    expect(keyFor("files", "a/b.txt")).toBe("files/a/b.txt");
    expect(keyFor("", "a/b.txt")).toBe("a/b.txt");
    expect(pathFromKey("files", "files/a/b.txt")).toBe("a/b.txt");
    expect(pathFromKey("files", "other/a.txt")).toBeNull();
    expect(pathFromKey("", "a/b.txt")).toBe("a/b.txt");
  });
});
