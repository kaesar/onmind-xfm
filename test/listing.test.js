import { describe, expect, test } from "bun:test";
import {
  fileEntry,
  folderEntry,
  isDescendant,
  paginate,
  sortEntries,
} from "../src/storage/listing.js";

describe("listing helpers", () => {
  test("sorts folders first, then entries by code point", () => {
    const items = [
      fileEntry("p/a.txt"),
      fileEntry("p/Z.txt"),
      folderEntry("p/z-folder"),
      folderEntry("p/A-folder"),
      fileEntry("p/b.txt"),
    ];
    expect(sortEntries(items).map((item) => `${item.kind}:${item.name}`)).toEqual([
      "folder:A-folder",
      "folder:z-folder",
      "file:Z.txt",
      "file:a.txt",
      "file:b.txt",
    ]);
  });

  test("paginates with the composite cursor without skipping entries", () => {
    const items = [
      fileEntry("p/a.txt"),
      fileEntry("p/m.txt"),
      fileEntry("p/z.txt"),
      folderEntry("p/b-folder"),
      folderEntry("p/y-folder"),
    ];

    const first = paginate(items, { limit: 2 });
    expect(first.folders.map((item) => item.name)).toEqual(["b-folder", "y-folder"]);
    expect(first.files).toEqual([]);
    expect(first.next).toBe("0:y-folder");

    const second = paginate(items, { limit: 2, cursor: first.next });
    expect(second.folders).toEqual([]);
    expect(second.files.map((item) => item.name)).toEqual(["a.txt", "m.txt"]);
    expect(second.next).toBe("1:m.txt");

    const third = paginate(items, { limit: 2, cursor: second.next });
    expect(third.files.map((item) => item.name)).toEqual(["z.txt"]);
    expect(third.next).toBeNull();

    const past = paginate(items, { limit: 2, cursor: "1:zzz" });
    expect(past).toEqual({ folders: [], files: [], next: null });
  });

  test("strips internal kind field from returned entries", () => {
    const page = paginate([folderEntry("docs"), fileEntry("docs/a.txt", { size: 3 })], {
      limit: 10,
    });
    expect(page.folders).toEqual([{ name: "docs", path: "docs" }]);
    expect(page.files).toEqual([
      {
        name: "a.txt",
        path: "docs/a.txt",
        size: 3,
        lastModified: null,
        etag: null,
        contentType: null,
      },
    ]);
  });

  test("recognises descendants but not the path itself", () => {
    expect(isDescendant("a", "a/b")).toBe(true);
    expect(isDescendant("a", "a/b/c")).toBe(true);
    expect(isDescendant("a", "a")).toBe(false);
    expect(isDescendant("a", "ab/c")).toBe(false);
    expect(isDescendant("a/b", "a")).toBe(false);
    expect(isDescendant("", "a")).toBe(true);
  });
});
