import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  type BatchSource,
  folderSources,
  isSafeRelativePath,
  normalizeSourceName,
  prepareSource,
  readFileBytes,
  zipSources,
} from "./batchSources.ts";

/**
 * Synthetic File helper: jsdom `File` may lack `arrayBuffer`, and we want to
 * control declared `size` without allocating huge buffers. Only `name`, `size`,
 * `webkitRelativePath` and `arrayBuffer()` are used by the production code.
 */
function sf(name: string, content: string | Uint8Array, rel?: string, sizeOverride?: number): File {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return {
    name,
    size: sizeOverride ?? bytes.length,
    webkitRelativePath: rel ?? name,
    arrayBuffer: () =>
      Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
  } as unknown as File;
}

/** A synthetic file that must never be read (for size-based rejection tests). */
function unreadable(name: string, size: number, rel?: string): File {
  return {
    name,
    size,
    webkitRelativePath: rel ?? name,
    arrayBuffer: () => {
      throw new Error("payload should not be read for this case");
    },
  } as unknown as File;
}

async function unzipped(file: File): Promise<Record<string, Uint8Array>> {
  const bytes = await readFileBytes(file);
  return unzipSync(bytes);
}

function str(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

const MIB = 1024 * 1024;

describe("zipSources", () => {
  it("produces one source per zip, preserving invalid choices as error rows", () => {
    const rows = zipSources([
      sf("a.zip", "x", "sel/a.zip"),
      sf("b.pdf", "x", "sel/b.pdf"), // non-zip -> error row
      sf("C.ZIP", "x", "sel/C.ZIP"), // uppercase ext ok
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0].zipFile?.name).toBe("a.zip");
    expect(rows[1].error).toMatch(/ZIP/i);
    expect(rows[1].zipFile).toBeUndefined();
    expect(rows[2].zipFile?.name).toBe("C.ZIP");
  });

  it("supports 20 zips and surfaces the 21st as an error row (no silent truncation)", () => {
    const files = Array.from({ length: 21 }, (_, i) => sf(`z${i}.zip`, "x", `sel/z${i}.zip`));
    const rows = zipSources(files);
    const zipRows = rows.filter((r) => r.zipFile);
    const errRows = rows.filter((r) => r.error);
    expect(zipRows).toHaveLength(20);
    expect(errRows).toHaveLength(1);
    expect(errRows[0].error).toMatch(/too many/i);
    expect(rows).toHaveLength(21); // nothing silently lost
  });

  it("assigns unique ids", () => {
    const rows = zipSources([sf("a.zip", "x"), sf("b.zip", "x")]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });
});

describe("folderSources: case layout", () => {
  it("treats one selected root folder as one case", () => {
    const rows = folderSources(
      [
        sf("one.pdf", "1", "CaseA/one.pdf"),
        sf("two.pdf", "2", "CaseA/sub/two.pdf"),
        sf("loose.pdf", "3", "CaseA/loose.pdf"),
      ],
      "case",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBeUndefined();
    expect(rows[0].name).toBe("CaseA");
    expect(rows[0].entries?.map((e) => e.path)).toEqual(["one.pdf", "sub/two.pdf", "loose.pdf"]);
  });

  it("does not read payload upfront", () => {
    const rows = folderSources([unreadable("big.pdf", 60 * MIB, "CaseA/big.pdf")], "case");
    expect(rows).toHaveLength(1);
    expect(rows[0].entries?.[0].file.size).toBe(60 * MIB);
  });
});

describe("folderSources: parent layout", () => {
  it("each immediate child folder is one case; root loose files become error rows", () => {
    const rows = folderSources(
      [
        sf("a.pdf", "a", "Root/CaseOne/a.pdf"),
        sf("b.pdf", "b", "Root/CaseOne/nested/b.pdf"),
        sf("c.pdf", "c", "Root/CaseTwo/c.pdf"),
        sf("loose.pdf", "l", "Root/loose.pdf"), // loose at root -> error
      ],
      "parent",
    );
    const cases = rows.filter((r) => r.entries);
    const errs = rows.filter((r) => r.error);
    expect(cases).toHaveLength(2);
    const byName = Object.fromEntries(cases.map((c) => [c.name, c.entries]));
    expect(byName.CaseOne?.map((e) => e.path)).toEqual(["a.pdf", "nested/b.pdf"]);
    expect(byName.CaseTwo?.map((e) => e.path)).toEqual(["c.pdf"]);
    expect(errs).toHaveLength(1);
    expect(errs[0].name).toBe("loose.pdf");
    expect(errs[0].error).toMatch(/loose|root/i);
  });

  it("groups up to 20 child folders without error, 21st selection errors out", () => {
    const files = Array.from({ length: 20 }, (_, i) => sf("x.pdf", "x", `Root/Case${i}/x.pdf`));
    expect(folderSources(files, "parent").filter((r) => r.entries)).toHaveLength(20);

    const tooMany = Array.from({ length: 21 }, (_, i) => sf("x.pdf", "x", `Root/Case${i}/x.pdf`));
    const rows = folderSources(tooMany, "parent");
    expect(rows.some((r) => r.error && /too many/i.test(r.error))).toBe(true);
  });
});

describe("folderSources: validation", () => {
  it("rejects non-pdf leaf files as error rows", () => {
    const rows = folderSources(
      [sf("one.pdf", "1", "CaseA/one.pdf"), sf("note.txt", "t", "CaseA/note.txt")],
      "case",
    );
    expect(rows.some((r) => r.error && /pdf/i.test(r.error))).toBe(true);
    const caseRow = rows.find((r) => r.entries);
    expect(caseRow).toBeUndefined();
  });

  it("accepts uppercase .PDF extension (case-insensitive)", () => {
    const rows = folderSources([sf("Scan.PDF", "1", "CaseA/Scan.PDF")], "case");
    expect(rows.find((r) => r.entries)?.entries).toHaveLength(1);
  });

  it("rejects traversal / backslash / absolute paths", () => {
    expect(isSafeRelativePath("a/../b.pdf")).toBe(false);
    expect(isSafeRelativePath("a\\b.pdf")).toBe(false);
    expect(isSafeRelativePath("/a/b.pdf")).toBe(false);
    expect(isSafeRelativePath("a/./b.pdf")).toBe(false);
    expect(isSafeRelativePath("a//b.pdf")).toBe(false);
    expect(isSafeRelativePath("sub/dir/x.pdf")).toBe(true);
  });

  it("surfaces traversal via folderSources", () => {
    const rows = folderSources([sf("evil.pdf", "x", "CaseA/../../evil.pdf")], "case");
    expect(rows.some((r) => r.error && /unsafe|path/i.test(r.error ?? ""))).toBe(true);
  });

  it("rejects case-insensitive duplicate paths", () => {
    const rows = folderSources(
      [sf("a.pdf", "1", "CaseA/a.pdf"), sf("A.PDF", "2", "CaseA/A.PDF")],
      "case",
    );
    expect(rows.some((r) => r.error && /duplicate/i.test(r.error))).toBe(true);
    expect(rows.find((r) => r.entries)).toBeUndefined();
  });

  it("validates names with NFKC (letters/numbers required; length <= 256 codepoints)", () => {
    expect(normalizeSourceName("  Policy-42  ")).toBe("Policy-42");
    expect(() => normalizeSourceName("   ")).toThrow(/blank/i);
    expect(() => normalizeSourceName("---:::")).toThrow(/letter or number/i);
    // NFKC composes the compatibility form (ﬁ -> fi) and full-width digits.
    expect(normalizeSourceName("ﬁ")).toBe("fi");
    expect(normalizeSourceName("１２３")).toBe("123");
    // 257 codepoints is too long; 256 is fine.
    expect(() => normalizeSourceName("字".repeat(257))).toThrow(/256/i);
    expect(normalizeSourceName("字".repeat(256))).toHaveLength(256);
  });

  it("surfaces a punctuation-only case name as an error row", () => {
    const rows = folderSources([sf("x.pdf", "x", "___/x.pdf")], "case");
    // "___" has no letters/numbers after NFKC normalization.
    expect(rows.some((r) => r.error && /letter or number|name/i.test(r.error ?? ""))).toBe(true);
  });
});

describe("prepareSource: existing ZIP", () => {
  it("returns the same ZIP file unchanged", async () => {
    const zip = sf("already.zip", "PK\x03\x04 bytes", "sel/already.zip");
    const source: BatchSource = { id: "s1", name: "already.zip", zipFile: zip };
    await expect(prepareSource(source)).resolves.toBe(zip);
  });

  it("rejects a non-zip extension", async () => {
    const source: BatchSource = {
      id: "s1",
      name: "doc.pdf",
      zipFile: sf("doc.pdf", "x"),
    };
    await expect(prepareSource(source)).rejects.toThrow(/\.zip|extension/i);
  });

  it("rejects a ZIP larger than 10 MiB without reading it", async () => {
    const source: BatchSource = {
      id: "s1",
      name: "big.zip",
      zipFile: unreadable("big.zip", 11 * MIB),
    };
    await expect(prepareSource(source)).rejects.toThrow(/10 MiB/i);
  });
});

describe("prepareSource: packaging folders", () => {
  it("unzips to the same bytes/paths and names the zip after the case", async () => {
    const source: BatchSource = {
      id: "s1",
      name: "CaseOne",
      entries: [
        { file: sf("a.pdf", "hello-a", "Root/CaseOne/a.pdf"), path: "a.pdf" },
        { file: sf("b.pdf", "hello-b", "Root/CaseOne/sub/b.pdf"), path: "sub/b.pdf" },
      ],
    };
    const out = await prepareSource(source);
    expect(out.name).toBe("CaseOne.zip");
    const map = await unzipped(out);
    expect(Object.keys(map).sort()).toEqual(["a.pdf", "sub/b.pdf"]);
    expect(str(map["a.pdf"])).toBe("hello-a");
    expect(str(map["sub/b.pdf"])).toBe("hello-b");
  });

  it("preserves exact Java-serialized PDF bytes with a .pdf extension", async () => {
    // 0xAC 0xED Java serialization magic + a NUL byte + a high byte.
    const serialized = new Uint8Array([0xac, 0xed, 0x00, 0x05, 0x73, 0x72, 0x00, 0xff, 0xfe]);
    const source: BatchSource = {
      id: "s1",
      name: "Serialized",
      entries: [
        { file: sf("payload.pdf", serialized, "Root/Serialized/payload.pdf"), path: "payload.pdf" },
      ],
    };
    const map = await unzipped(await prepareSource(source));
    expect(Array.from(map["payload.pdf"])).toEqual(Array.from(serialized));
  });

  it("rejects too many files (>100) before reading payloads", async () => {
    const entries = Array.from({ length: 101 }, (_, i) => ({
      file: unreadable(`f${i}.pdf`, 10),
      path: `f${i}.pdf`,
    }));
    const source: BatchSource = { id: "s1", name: "Many", entries };
    await expect(prepareSource(source)).rejects.toThrow(/too many files|maximum 100/i);
  });

  it("rejects a single file over 50 MiB before reading its payload", async () => {
    const source: BatchSource = {
      id: "s1",
      name: "Huge",
      entries: [{ file: unreadable("huge.pdf", 51 * MIB), path: "huge.pdf" }],
    };
    await expect(prepareSource(source)).rejects.toThrow(/50 MiB/i);
  });

  it("rejects a case over 250 MiB (sum) before reading payloads", async () => {
    const entries = Array.from({ length: 6 }, () => ({
      file: unreadable("f.pdf", 45 * MIB),
      path: `f.pdf`,
    }));
    // Make paths unique to satisfy earlier checks.
    entries.forEach((e, i) => {
      e.path = `f${i}.pdf`;
    });
    const source: BatchSource = { id: "s1", name: "Big", entries };
    await expect(prepareSource(source)).rejects.toThrow(/250 MiB/i);
  });

  it("errors on an empty source", async () => {
    await expect(prepareSource({ id: "s1", name: "Empty", entries: [] })).rejects.toThrow();
  });
});

describe("folder completeness", () => {
  it("fails the invalid child case while preserving valid siblings", () => {
    const rows = folderSources(
      [
        sf("a.pdf", "a", "Root/Bad/a.pdf"),
        sf("note.txt", "bad", "Root/Bad/note.txt"),
        sf("b.pdf", "b", "Root/Good/b.pdf"),
      ],
      "parent",
    );
    expect(rows.find((row) => row.name === "Bad")?.error).toMatch(/pdf/i);
    expect(rows.filter((row) => row.entries).map((row) => row.name)).toEqual(["Good"]);
  });
  it("does not truncate a case with 101 PDFs into an uploadable archive", () => {
    const rows = folderSources(
      Array.from({ length: 101 }, (_, i) => sf(`${i}.pdf`, "x", `Root/Case/${i}.pdf`)),
      "parent",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toMatch(/too many files/i);
    expect(rows[0].entries).toBeUndefined();
  });
  it("does not omit an unsafe path and save the rest of its case", () => {
    const rows = folderSources(
      [sf("a.pdf", "a", "Root/Case/a.pdf"), sf("evil.pdf", "bad", "Root/Case/../evil.pdf")],
      "parent",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toMatch(/unsafe/i);
    expect(rows[0].entries).toBeUndefined();
  });
});
