/**
 * Batch source / folder ZIP helpers for POS batch saving.
 *
 * These are pure frontend helpers that turn multi-file / folder selections into
 * `BatchSource` rows and package a folder selection into a ZIP without ever
 * buffering a whole case at once (streaming fflate `Zip` + `ZipDeflate`).
 *
 * The backend remains the final validator: we preserve original bytes and only
 * guard against sizes/paths/names that are already known to be unsafe. Payload
 * bytes are never read upfront (only during `prepareSource`).
 */
import { Zip, ZipDeflate } from "fflate";

export interface BatchSource {
  id: string;
  name: string;
  zipFile?: File;
  entries?: { file: File; path: string }[];
  error?: string;
}

export type FolderLayout = "case" | "parent";

// ---------------------------------------------------------------------------
// Limits (mirrored from the backend contract; backend is the final validator).
// ---------------------------------------------------------------------------
const MIB = 1024 * 1024;
const MAX_SOURCES = 20; // ZIP sources or folder cases per selection
const MAX_CASE_FILES = 100; // files per case
const MAX_FILE_BYTES = 50 * MIB; // one file buffer at a time
const MAX_CASE_BYTES = 250 * MIB; // case uncompressed total
const MAX_OUTPUT_BYTES = 10 * MIB; // produced ZIP / existing ZIP
const MAX_RATIO = 100; // uncompressed / compressed guard
const MAX_EREF_CODEPOINTS = 256;

// ---------------------------------------------------------------------------
// Id generation (unique across a session so UI lists never collide).
// ---------------------------------------------------------------------------
let idSeq = 0;
function nextId(): string {
  idSeq += 1;
  return `bs-${idSeq}`;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------
function lowerExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function isPdf(name: string): boolean {
  return lowerExt(name) === "pdf";
}

function isZip(name: string): boolean {
  return lowerExt(name) === "zip";
}

/**
 * Read a whole file into memory (used only inside `prepareSource`, one file at
 * a time). Falls back to `FileReader` when `File.arrayBuffer` is unavailable
 * (older jsdom). Never call this upfront on a whole case.
 */
export function readFileBytes(file: File): Promise<Uint8Array> {
  const withBuffer = file as unknown as {
    arrayBuffer?: () => Promise<ArrayBuffer | ArrayBufferLike>;
  };
  if (typeof withBuffer.arrayBuffer === "function") {
    return Promise.resolve(withBuffer.arrayBuffer()).then(
      (buf) => new Uint8Array(buf as ArrayBufferLike),
    );
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    if (typeof FileReader === "undefined") {
      reject(new Error("Unable to read file in this environment."));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(new Error(`Could not read "${file.name}".`));
    reader.readAsArrayBuffer(file);
  });
}

// ---------------------------------------------------------------------------
// Name validation (NFKC, matching backend normalization)
// ---------------------------------------------------------------------------
/** Returns the normalized (NFKC, trimmed) name, or throws a safe error. */
export function normalizeSourceName(raw: string): string {
  const normalized = (raw ?? "").normalize("NFKC").trim();
  const codepoints = Array.from(normalized).length;
  if (codepoints === 0) {
    throw new Error("Name is blank.");
  }
  if (codepoints > MAX_EREF_CODEPOINTS) {
    throw new Error("Name is longer than 256 characters.");
  }
  // Must contain at least one Unicode letter or number (rejects punctuation-only).
  if (!/\p{L}|\p{Nd}/u.test(normalized)) {
    throw new Error("Name must contain at least one letter or number.");
  }
  return normalized;
}

/** Non-throwing variant used when building error rows. */
function nameError(raw: string): string | null {
  try {
    normalizeSourceName(raw);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "Invalid name.";
  }
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------
/** Rejects absolute paths, backslashes, traversal and empty segments. */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0) return false;
  if (path.includes("\\")) return false; // backslash (Windows separators)
  if (path.includes("\0")) return false; // NUL
  if (path.startsWith("/")) return false; // absolute
  if (path.endsWith("/")) return false;
  const segments = path.split("/");
  for (const seg of segments) {
    if (seg.length === 0) return false; // empty segment (double slash)
    if (seg === ".") return false;
    if (seg === "..") return false; // traversal
    for (let i = 0; i < seg.length; i += 1) {
      const code = seg.charCodeAt(i);
      if (code < 0x20) return false; // control characters
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Relative path extraction (webview folder pickers expose webkitRelativePath)
// ---------------------------------------------------------------------------
function relPathOf(file: File): string {
  const rel = (file as unknown as { webkitRelativePath?: string }).webkitRelativePath ?? "";
  return rel.length > 0 ? rel : file.name;
}

function errorRow(name: string, error: string): BatchSource {
  return { id: nextId(), name, error };
}

// ---------------------------------------------------------------------------
// zipSources
// ---------------------------------------------------------------------------
/**
 * One source per selected `.zip` file. Invalid choices (non-ZIP files) are kept
 * as visible error rows rather than discarded. Supports up to 20 ZIP sources;
 * any ZIP beyond the 20th becomes an error row (never silently dropped).
 */
export function zipSources(files: File[]): BatchSource[] {
  const rows: BatchSource[] = [];
  let zipCount = 0;
  for (const file of files) {
    if (!isZip(file.name)) {
      rows.push(errorRow(file.name, "Not a ZIP file."));
      continue;
    }
    zipCount += 1;
    if (zipCount > MAX_SOURCES) {
      rows.push(
        errorRow(file.name, `Too many ZIP sources (maximum ${MAX_SOURCES} per selection).`),
      );
      continue;
    }
    rows.push({ id: nextId(), name: file.name, zipFile: file });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// folderSources
// ---------------------------------------------------------------------------
interface PendingCase {
  name: string;
  entries: { file: File; path: string }[];
}

/**
 * Group a folder selection into one `BatchSource` per case using
 * `webkitRelativePath`.
 *
 * - `case`:   the whole selected root folder is a single case; the root folder
 *             name is used as the source name (ZIP basename / eRef).
 * - `parent`: each immediate child folder of the root is its own case; loose
 *             files sitting directly in the root become error rows instead of
 *             being mixed into a case.
 *
 * Every leaf must be a `.pdf` (case-insensitive, incl. Java-serialized PDF
 * bytes which keep the `.pdf` extension). Paths are kept relative to the case,
 * validated for traversal/backslash/absolute safety and case-insensitive
 * duplicates. Payload bytes are never read here.
 */
export function folderSources(files: File[], layout: FolderLayout): BatchSource[] {
  if (files.length === 0) return [];
  const rows: BatchSource[] = [];
  const root = files
    .map(relPathOf)
    .find((path) => path.includes("/"))
    ?.split("/")[0];
  const cases = new Map<string, PendingCase & { seen: Set<string>; error?: string }>();
  const getCase = (name: string) => {
    let pending = cases.get(name);
    if (!pending) {
      pending = { name, entries: [], seen: new Set() };
      cases.set(name, pending);
    }
    return pending;
  };
  for (const file of files) {
    const segments = relPathOf(file).split("/");
    const underRoot = root && segments[0] === root;
    if (layout === "parent" && (!underRoot || segments.length < 3 || !segments[1])) {
      rows.push(errorRow(file.name, "Loose files in the root folder are not part of any case."));
      continue;
    }
    const pending = getCase(layout === "case" ? (root ?? "Selection") : segments[1]);
    const path = segments.slice(layout === "case" ? 1 : 2).join("/");
    let problem: string | undefined;
    if (!underRoot || segments.length < 2) {
      problem = "Files must be inside a single root folder for a case.";
    } else if (!isPdf(file.name)) {
      problem = `Only .pdf files are supported; found "${file.name}".`;
    } else if (!isSafeRelativePath(path)) {
      problem = `Unsafe file path in case "${pending.name}".`;
    } else if (pending.seen.has(path.toLowerCase())) {
      problem = "Duplicate file paths (case-insensitive) in this case.";
    } else if (pending.entries.length >= MAX_CASE_FILES) {
      problem = `Too many files in this case (maximum ${MAX_CASE_FILES}).`;
    }
    if (problem) {
      pending.error ??= problem;
      continue;
    }
    pending.seen.add(path.toLowerCase());
    pending.entries.push({ file, path });
  }
  for (const pending of cases.values()) {
    const problem =
      cases.size > MAX_SOURCES
        ? `Too many cases (maximum ${MAX_SOURCES} per selection).`
        : (pending.error ?? nameError(pending.name));
    if (problem) {
      // Reject the entire case, rather than saving a folder with omitted files.
      rows.push(errorRow(pending.name, problem));
    } else {
      rows.push({ id: nextId(), name: pending.name, entries: pending.entries });
    }
  }
  return dedupeErrorRows(rows);
}

/** Collapse identical error rows (same name + message) to reduce noise. */
function dedupeErrorRows(rows: BatchSource[]): BatchSource[] {
  const out: BatchSource[] = [];
  const seen = new Map<string, BatchSource>();
  for (const row of rows) {
    if (row.error) {
      const key = `${row.name}\u0000${row.error}`;
      if (seen.has(key)) continue;
      seen.set(key, row);
    }
    out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------
// prepareSource
// ---------------------------------------------------------------------------
/**
 * Resolve a source to an uploadable ZIP `File`.
 *
 * - ZIP source: returns the existing ZIP unchanged after an extension and
 *   10 MiB size check.
 * - Folder source: streams the case files into `${name}.zip` using fflate
 *   `Zip` + `ZipDeflate`, reading one file buffer at a time (never the whole
 *   case at once) with these guards: single file <= 50 MiB, case uncompressed
 *   <= 250 MiB, <= 100 files, output <= 10 MiB, ratio <= 100. Size violations
 *   are rejected before reading huge files.
 *
 * Throws safe, useful errors. File contents are never persisted by this call.
 */
export async function prepareSource(source: BatchSource): Promise<File> {
  if (source.error) {
    throw new Error(source.error);
  }

  if (source.zipFile) {
    if (!isZip(source.zipFile.name)) {
      throw new Error("ZIP source must have a .zip extension.");
    }
    if (source.zipFile.size > MAX_OUTPUT_BYTES) {
      throw new Error("ZIP is larger than 10 MiB.");
    }
    return source.zipFile;
  }

  const entries = source.entries ?? [];
  if (entries.length === 0) {
    throw new Error("There are no files to package.");
  }
  if (entries.length > MAX_CASE_FILES) {
    throw new Error(`Too many files to package (maximum ${MAX_CASE_FILES}).`);
  }

  const name = normalizeSourceName(source.name);

  // Reject known size violations up front (before reading any bytes).
  let total = 0;
  for (const entry of entries) {
    if (entry.file.size > MAX_FILE_BYTES) {
      throw new Error(`"${entry.file.name}" is larger than 50 MiB.`);
    }
    if (total + entry.file.size > MAX_CASE_BYTES) {
      throw new Error("Case is larger than 250 MiB (uncompressed).");
    }
    total += entry.file.size;
  }

  return zipEntries(`${name}.zip`, entries, total);
}

let yieldToUi: (() => Promise<void>) | null = null;
function nextTick(): Promise<void> {
  if (!yieldToUi) {
    yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return yieldToUi();
}

async function zipEntries(
  name: string,
  entries: { file: File; path: string }[],
  total: number,
): Promise<File> {
  const chunks: Uint8Array[] = [];
  let compressed = 0;
  let failure: Error | null = null;
  let finalized = false;

  const zip = new Zip((err, data, final) => {
    if (failure) return;
    if (err) {
      failure = new Error("Could not package the folder.");
      return;
    }
    compressed += data.length;
    if (compressed > MAX_OUTPUT_BYTES) {
      failure = new Error("Packaged ZIP is larger than 10 MiB.");
      return;
    }
    chunks.push(data);
    if (final) finalized = true;
  });

  for (const entry of entries) {
    if (failure) break;
    // Read exactly one file at a time; drop the reference immediately after
    // pushing so we never hold more than one uncompressed buffer.
    const bytes = await readFileBytes(entry.file);
    if (bytes.length > MAX_FILE_BYTES) {
      throw new Error(`"${entry.file.name}" is larger than 50 MiB.`);
    }
    const deflater = new ZipDeflate(entry.path, { level: 6 });
    zip.add(deflater);
    deflater.push(bytes, true);
    // Allow fflate to drain and keep the UI responsive before reading the next file.
    await nextTick();
  }

  if (!failure) zip.end();

  // fflate may emit the final central-directory chunk asynchronously after
  // `end()`; give it a moment to settle.
  if (!failure && !finalized) {
    await nextTick();
  }

  if (failure) throw failure;
  if (compressed === 0) {
    throw new Error("Packaged ZIP is empty.");
  }
  // Compression ratio guard (guards against pathological zip-bomb style input).
  if (total > 0 && compressed * MAX_RATIO < total) {
    throw new Error("Packaged ZIP compression ratio is too high.");
  }

  return new File(chunks as unknown as BlobPart[], name, {
    type: "application/zip",
  });
}
