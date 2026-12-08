import { useCallback, useEffect, useRef, useState } from "react";
import {
  type ApiError,
  type DuplicateAction,
  getIngestionJob,
  UploadCancelledError,
  uploadZip,
} from "../api";
import {
  type BatchSource,
  type FolderLayout,
  folderSources,
  prepareSource,
  zipSources,
} from "../batchSources";

interface Props {
  onUnauthorized: () => void;
  onSaved: (posRecordId: string) => void;
  onProcessingCompleted?: () => void;
}

/** Non-standard attributes exposed by webkit directory pickers. */
type DirectoryAttributes = { webkitdirectory: string; directory: string };

type RowStatus =
  | "queued"
  | "preparing"
  | "uploading"
  | "saved"
  | "duplicate"
  | "skipped"
  | "failed";

interface Row {
  id: string;
  name: string;
  source: BatchSource;
  status: RowStatus;
  progress: number | null;
  error?: string;
  errorCode?: string;
  /** Invalid at selection time: shown in the report but never uploaded or retried. */
  invalid?: boolean;
  /** Stable idempotency key for the current item/action; reused across network retries. */
  idempotencyKey?: string;
  action: DuplicateAction;
  posRecordId?: string;
  jobId?: string;
  /** Bounded OCR/ingestion polling outcome (optional feature). */
  processing?: "pending" | "completed" | "failed" | "running";
  processingError?: string;
}

// Bounded job polling: ~60 ticks of 5s ~= 5 minutes, never overlapping, never infinite.
const POLL_INTERVAL_MS = 5000;
const POLL_MAX_MS = 5 * 60 * 1000;

/** Sentinel used to unwind the serial queue when the session expires mid-batch. */
class UnauthorizedSignal extends Error {}

function makeKey(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `key-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isDuplicateCode(code: string | undefined): boolean {
  return code === "DUPLICATE_EREF_NUMBER" || code === "DUPLICATE_POLICY_NUMBER";
}

function isApiErrorLike(value: unknown): value is ApiError {
  return typeof value === "object" && value !== null && "status" in value;
}

/** Safe, human-readable reasons following the same sanitising patterns as the single upload. */
function describeBatchError(error: unknown): string {
  if (error instanceof UploadCancelledError) return "Upload cancelled.";
  if (isApiErrorLike(error)) {
    const e = error as ApiError;
    if (e.status === 401) return "Your session has expired. Please sign in again.";
    if (e.status === 403)
      return "You are not allowed to upload, or your request token was invalid.";
    if (e.status === 409) {
      if (isDuplicateCode(e.code))
        return "A record with this eRef or policy number already exists.";
      return "This upload was already recorded. Check the record before retrying.";
    }
    if (e.status === 413) return "The archive is too large (maximum 10 MiB).";
    if (e.status === 415 || e.status === 422)
      return "The archive could not be read. Ensure it is a valid, uncorrupted ZIP file.";
    if (e.status === 0) return "The backend could not be reached.";
    if (e.status >= 500) return "The backend failed to process the upload.";
    return e.detail || e.title || "Upload failed.";
  }
  return error instanceof Error && error.message ? error.message : "Upload failed.";
}

function processingMessage(job: { errorCode: string | null; errorMessage: string | null }): string {
  const code = job.errorCode ? ` (${job.errorCode})` : "";
  const message = job.errorMessage ? `: ${job.errorMessage}` : "";
  return `Processing failed${code}${message}`;
}

function toRow(source: BatchSource): Row {
  if (source.error) {
    return {
      id: source.id,
      name: source.name,
      source,
      status: "failed",
      progress: null,
      error: source.error,
      invalid: true,
      action: "REJECT",
    };
  }
  return {
    id: source.id,
    name: source.name,
    source,
    status: "queued",
    progress: null,
    action: "REJECT",
  };
}

function statusLabel(status: RowStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "preparing":
      return "Preparing";
    case "uploading":
      return "Uploading";
    case "saved":
      return "Saved";
    case "duplicate":
      return "Duplicate";
    case "skipped":
      return "Skipped";
    case "failed":
      return "Failed";
  }
}

export default function BatchUploadPanel({
  onUnauthorized,
  onSaved,
  onProcessingCompleted,
}: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);

  // Authoritative row list mutated imperatively during a run; `setRows` only mirrors it for render.
  const rowsRef = useRef<Row[]>([]);
  const mountedRef = useRef(true);
  const runningRef = useRef(false); // synchronous double-click / overlap guard
  const runTokenRef = useRef(0); // invalidates an in-flight upload queue
  const pollTokenRef = useRef(0); // invalidates in-flight job polling
  const abortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  const sync = useCallback(() => {
    if (mountedRef.current) setRows(rowsRef.current.map((row) => ({ ...row })));
  }, []);

  const clearPollTimers = useCallback(() => {
    for (const timer of pollTimersRef.current) clearTimeout(timer);
    pollTimersRef.current = [];
  }, []);

  // Unmount (logout / 401 navigation): cancel requests + timers, no later state changes.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runTokenRef.current += 1;
      pollTokenRef.current += 1;
      for (const timer of pollTimersRef.current) clearTimeout(timer);
      pollTimersRef.current = [];
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const startPolling = useCallback(
    (accepted: Row[]) => {
      if (accepted.length === 0) return;
      pollTokenRef.current += 1;
      clearPollTimers();
      pollAbortRef.current?.abort();
      const token = pollTokenRef.current;
      const controller = new AbortController();
      pollAbortRef.current = controller;
      const startedAt = Date.now();
      let inFlight = false;

      const finish = () => {
        if (token !== pollTokenRef.current || !mountedRef.current) return;
        pollAbortRef.current = null;
        onProcessingCompleted?.();
      };

      const tick = async (): Promise<void> => {
        if (token !== pollTokenRef.current || !mountedRef.current || controller.signal.aborted)
          return;
        if (inFlight) return;
        if (Date.now() - startedAt >= POLL_MAX_MS) {
          for (const row of rowsRef.current) {
            if (
              row.status === "saved" &&
              (row.processing === "pending" || row.processing === "running")
            ) {
              row.processingError = "Processing is still running. Refresh the records to check.";
            }
          }
          sync();
          finish();
          return;
        }
        const pending = rowsRef.current.filter(
          (row) =>
            row.status === "saved" &&
            row.jobId &&
            (row.processing === "pending" || row.processing === "running"),
        );
        if (pending.length === 0) {
          finish();
          return;
        }
        inFlight = true;
        try {
          let unauthorized = false;
          for (const row of pending) {
            const outcome = await getIngestionJob(row.jobId as string, controller.signal);
            if (token !== pollTokenRef.current || !mountedRef.current || controller.signal.aborted)
              return;
            if (outcome.ok) {
              if (outcome.job.status === "COMPLETED") row.processing = "completed";
              else if (outcome.job.status === "FAILED") {
                // A failed OCR case stays Saved; it is never re-uploaded on retry.
                row.processing = "failed";
                row.processingError = processingMessage(outcome.job);
              } else {
                row.processing = "running";
              }
            } else if (outcome.error.status === 401) {
              unauthorized = true;
              break;
            }
          }
          inFlight = false;
          if (unauthorized) {
            pollTokenRef.current += 1;
            for (const timer of pollTimersRef.current) clearTimeout(timer);
            pollTimersRef.current = [];
            sync();
            onUnauthorized();
            return;
          }
          sync();
          const stillPending = rowsRef.current.some(
            (row) =>
              row.status === "saved" &&
              row.jobId &&
              (row.processing === "pending" || row.processing === "running"),
          );
          if (!stillPending) {
            finish();
            return;
          }
          if (Date.now() - startedAt > POLL_MAX_MS) {
            for (const row of rowsRef.current) {
              if (
                row.status === "saved" &&
                row.jobId &&
                (row.processing === "pending" || row.processing === "running")
              ) {
                row.processingError = "Processing is still running. Refresh the records to check.";
              }
            }
            sync();
            finish();
          } else {
            pollTimersRef.current.push(setTimeout(() => void tick(), POLL_INTERVAL_MS));
          }
        } catch {
          inFlight = false;
          if (!controller.signal.aborted && token === pollTokenRef.current) {
            pollTimersRef.current.push(setTimeout(() => void tick(), POLL_INTERVAL_MS));
          }
        }
      };

      void tick();
    },
    [clearPollTimers, onProcessingCompleted, onUnauthorized, sync],
  );

  const processRow = useCallback(
    async (row: Row, controller: AbortController): Promise<void> => {
      row.status = "preparing";
      row.error = undefined;
      sync();
      let file: File;
      try {
        file = await prepareSource(row.source);
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        row.status = "failed";
        row.error = describeBatchError(error);
        sync();
        return;
      }
      if (!mountedRef.current || controller.signal.aborted) return;
      row.status = "uploading";
      row.progress = 0;
      sync();
      // Generate the key once; it is reused across every network retry of this item/action.
      if (!row.idempotencyKey) row.idempotencyKey = makeKey();

      try {
        const result = await uploadZip(
          {
            file,
            signal: controller.signal,
            onProgress: (percent) => {
              if (mountedRef.current && !controller.signal.aborted) {
                row.progress = percent;
                sync();
              }
            },
          },
          { idempotencyKey: row.idempotencyKey, duplicateAction: row.action },
        );
        if (!mountedRef.current || controller.signal.aborted) return;
        row.status = "saved";
        row.progress = 100;
        row.posRecordId = result.posRecordId;
        row.jobId = result.jobId;
        row.processing = result.jobId ? "pending" : "completed";
        row.error = undefined;
        sync();
        // Durable save (202) is separate from OCR processing completion.
        onSaved(result.posRecordId);
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (error instanceof UploadCancelledError) return;
        if (isApiErrorLike(error) && (error as ApiError).status === 401) {
          row.status = "queued";
          sync();
          throw new UnauthorizedSignal();
        }
        if (
          isApiErrorLike(error) &&
          (error as ApiError).status === 409 &&
          isDuplicateCode((error as ApiError).code)
        ) {
          // Keep queue running past duplicates; require an individual decision afterwards.
          row.status = "duplicate";
          row.errorCode = (error as ApiError).code;
          row.error = describeBatchError(error);
          sync();
          return;
        }
        // Ordinary version / idempotency-mismatch 409s and every other error are plain failures.
        row.status = "failed";
        row.error = describeBatchError(error);
        sync();
      }
    },
    [onSaved, sync],
  );

  const runQueue = useCallback(
    async (targets: Row[]): Promise<void> => {
      if (targets.length === 0) return;
      const token = runTokenRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      runningRef.current = true;
      setRunning(true);
      const accepted: Row[] = [];
      let unauthorized = false;

      for (const row of targets) {
        if (token !== runTokenRef.current || !mountedRef.current || controller.signal.aborted)
          break;
        try {
          await processRow(row, controller);
        } catch (error) {
          if (error instanceof UnauthorizedSignal) {
            unauthorized = true;
            break;
          }
          row.status = "failed";
          row.error = describeBatchError(error);
        }
        if (!mountedRef.current || controller.signal.aborted) break;
        if (row.status === "saved" && row.jobId) accepted.push(row);
      }

      runningRef.current = false;
      abortRef.current = null;
      if (unauthorized) {
        if (mountedRef.current) {
          setRunning(false);
          sync();
          onUnauthorized();
        }
        return;
      }
      if (mountedRef.current) setRunning(false);
      sync();
      startPolling(accepted);
    },
    [onUnauthorized, processRow, startPolling, sync],
  );

  const runBatch = useCallback(() => {
    if (runningRef.current) return; // double-click guard / reject overlap
    const fresh: Row[] = rowsRef.current.map((row) =>
      row.invalid
        ? { ...row }
        : {
            ...row,
            status: "queued" as RowStatus,
            progress: null,
            error: undefined,
            errorCode: undefined,
            idempotencyKey: undefined,
            action: "REJECT" as DuplicateAction,
            posRecordId: undefined,
            jobId: undefined,
            processing: undefined,
            processingError: undefined,
          },
    );
    rowsRef.current = fresh;
    runTokenRef.current += 1;
    pollTokenRef.current += 1; // stop any prior polling before a new batch
    clearPollTimers();
    sync();
    void runQueue(fresh.filter((row) => !row.invalid));
  }, [clearPollTimers, runQueue, sync]);

  const retryFailed = useCallback(() => {
    if (runningRef.current) return;
    const failed = rowsRef.current.filter((row) => row.status === "failed" && !row.invalid);
    if (failed.length === 0) return;
    for (const row of failed) {
      row.status = "queued";
      row.progress = null;
      row.error = undefined;
      // Original idempotency keys are retained so a retry replays the same action.
    }
    runTokenRef.current += 1;
    sync();
    void runQueue(failed);
  }, [runQueue, sync]);

  const skipDuplicate = useCallback(
    (id: string) => {
      if (runningRef.current) return;
      const row = rowsRef.current.find((candidate) => candidate.id === id);
      if (!row || row.status !== "duplicate") return;
      row.status = "skipped"; // leaves the existing record untouched
      row.error = undefined;
      sync();
    },
    [sync],
  );

  const keepBoth = useCallback(
    (id: string) => {
      if (runningRef.current) return;
      const row = rowsRef.current.find((candidate) => candidate.id === id);
      if (!row || row.status !== "duplicate") return;
      // A new explicit KEEP_BOTH attempt gets a new key, retained on its own retries.
      row.idempotencyKey = makeKey();
      row.action = "KEEP_BOTH";
      row.status = "queued";
      row.progress = null;
      row.error = undefined;
      row.errorCode = undefined;
      sync();
      void runQueue([row]); // only this row, not the whole batch
    },
    [runQueue, sync],
  );

  const addSelection = useCallback(
    (files: FileList | null, kind: "zip" | FolderLayout) => {
      if (runningRef.current) return; // no selection changes during a run
      if (!files || files.length === 0) return;
      const arr = Array.from(files);
      let sources: BatchSource[];
      try {
        sources = kind === "zip" ? zipSources(arr) : folderSources(arr, kind);
      } catch (error) {
        sources = [{ id: makeKey(), name: "Selection", error: describeBatchError(error) }];
      }
      pollTokenRef.current += 1;
      clearPollTimers();
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      rowsRef.current = sources.map(toRow);
      sync();
    },
    [clearPollTimers, sync],
  );

  const counts = rows.reduce(
    (acc, row) => {
      if (row.status === "saved") acc.saved += 1;
      else if (row.status === "skipped") acc.skipped += 1;
      else if (row.status === "failed") acc.failed += 1;
      else if (row.status === "duplicate") acc.awaiting += 1;
      else acc.pending += 1;
      return acc;
    },
    { saved: 0, skipped: 0, failed: 0, awaiting: 0, pending: 0 },
  );

  const canStart = !running && rows.some((row) => !row.invalid && row.status === "queued");
  const canRetry = !running && rows.some((row) => row.status === "failed" && !row.invalid);
  const hasReport = rows.length > 0;

  // Non-standard directory picker attributes; a plain spread keeps JSX excess-prop checking quiet.
  const directoryProps = { webkitdirectory: "", directory: "" } satisfies DirectoryAttributes;

  return (
    <section className="rounded border border-stone-300 bg-white p-4 dark:bg-slate-800">
      <h2 className="mb-3 text-lg font-semibold">Batch upload archives</h2>
      <p className="mb-3 text-sm text-stone-600 dark:text-stone-300">
        Select up to 20 cases. Saved archives stay on the server; selected files and this report
        remain in this tab.
      </p>

      <div className="space-y-3">
        <div>
          <label htmlFor="pos-batch-zip" className="block text-sm font-medium">
            ZIP files
          </label>
          <input
            id="pos-batch-zip"
            aria-label="ZIP files"
            type="file"
            accept=".zip,application/zip"
            multiple
            disabled={running}
            onChange={(event) => {
              addSelection(event.target.files, "zip");
              event.currentTarget.value = "";
            }}
            className="mt-1 block w-full text-sm disabled:opacity-50"
          />
        </div>
        <div>
          <label htmlFor="pos-batch-case" className="block text-sm font-medium">
            One case folder
          </label>
          <input
            id="pos-batch-case"
            aria-label="One case folder"
            type="file"
            disabled={running}
            {...directoryProps}
            onChange={(event) => {
              addSelection(event.target.files, "case");
              event.currentTarget.value = "";
            }}
            className="mt-1 block w-full text-sm disabled:opacity-50"
          />
        </div>
        <div>
          <label htmlFor="pos-batch-parent" className="block text-sm font-medium">
            Parent folder of cases
          </label>
          <input
            id="pos-batch-parent"
            aria-label="Parent folder of cases"
            type="file"
            disabled={running}
            {...directoryProps}
            onChange={(event) => {
              addSelection(event.target.files, "parent");
              event.currentTarget.value = "";
            }}
            className="mt-1 block w-full text-sm disabled:opacity-50"
          />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={runBatch}
          disabled={!canStart}
          className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
        >
          Start batch
        </button>
        <button
          type="button"
          onClick={retryFailed}
          disabled={!canRetry}
          className="rounded border border-stone-400 px-4 py-2 text-sm hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-slate-700"
        >
          Retry failed
        </button>
      </div>

      {hasReport ? (
        <div className="mt-3 flex flex-wrap gap-3 text-sm" aria-live="polite">
          <span>Saved: {counts.saved}</span>
          <span>Skipped: {counts.skipped}</span>
          <span>Failed: {counts.failed}</span>
          <span>Awaiting decision: {counts.awaiting}</span>
          <span>Pending: {counts.pending}</span>
        </div>
      ) : null}

      {hasReport ? (
        <ul className="mt-3 divide-y divide-stone-200 dark:divide-slate-700">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="w-56 truncate" title={row.name}>
                {row.name}
              </span>
              <span className="w-28 font-medium">{statusLabel(row.status)}</span>
              {row.status === "uploading" && row.progress !== null ? (
                <span className="w-16 text-stone-500">{row.progress}%</span>
              ) : null}
              {row.status === "saved" ? (
                <span className="text-stone-500">
                  {row.processing === "completed"
                    ? "Processing complete"
                    : row.processing === "failed"
                      ? (row.processingError ?? "Processing failed")
                      : (row.processingError ?? "Processing…")}
                </span>
              ) : null}
              {row.error && row.status !== "duplicate" ? (
                <span className="text-red-600 dark:text-red-400">{row.error}</span>
              ) : null}
              {row.status === "duplicate" ? (
                <span className="flex items-center gap-2">
                  <span className="text-amber-600 dark:text-amber-400">
                    {row.errorCode === "DUPLICATE_POLICY_NUMBER"
                      ? "Duplicate policy number"
                      : "Duplicate eRef"}
                  </span>
                  <button
                    type="button"
                    onClick={() => skipDuplicate(row.id)}
                    disabled={running}
                    className="rounded border border-stone-400 px-2 py-1 text-xs hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-slate-700"
                  >
                    Skip
                  </button>
                  <button
                    type="button"
                    onClick={() => keepBoth(row.id)}
                    disabled={running}
                    className="rounded border border-blue-500 px-2 py-1 text-xs text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-slate-700"
                  >
                    Keep both
                  </button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
