/// <reference types="@testing-library/jest-dom/vitest" />
/**
 * Focused component tests for BatchUploadPanel. The API and batch helpers are
 * mocked at the module boundary; nothing touches a real backend or fflate.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchSource } from "../batchSources";

const api = await import("../api");
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, uploadZip: vi.fn(), getIngestionJob: vi.fn() };
});

const bs = await import("../batchSources");
vi.mock("../batchSources", () => ({
  zipSources: vi.fn(),
  folderSources: vi.fn(),
  prepareSource: vi.fn(),
}));

import BatchUploadPanel from "./BatchUploadPanel";

const mockUpload = vi.mocked(api.uploadZip);
const mockGetJob = vi.mocked(api.getIngestionJob);
const mockZipSources = vi.mocked(bs.zipSources);
const mockPrepare = vi.mocked(bs.prepareSource);

const saved = { posRecordId: "pos-1", jobId: "" };
const networkError = { status: 0, code: "network_error", title: "Backend unavailable", detail: "" };
const duplicateEref = {
  status: 409,
  code: "DUPLICATE_EREF_NUMBER",
  title: "Conflict",
  detail: "dup eRef",
};

let uuidSeq = 0;

function validSources(names: string[]): BatchSource[] {
  return names.map((name, index) => ({
    id: `bs-${index + 1}`,
    name,
    zipFile: new File(["zip"], name, { type: "application/zip" }),
  }));
}

function selectZipFiles(count = 1): File[] {
  const files = Array.from(
    { length: count },
    (_, index) => new File(["zip"], `case-${index + 1}.zip`, { type: "application/zip" }),
  );
  fireEvent.change(screen.getByLabelText("ZIP files"), { target: { files } });
  return files;
}

function startBatch() {
  fireEvent.click(screen.getByRole("button", { name: "Start batch" }));
}

beforeEach(() => {
  uuidSeq = 0;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { randomUUID: () => `k-${++uuidSeq}` },
  });
  mockUpload.mockReset();
  mockGetJob.mockReset();
  mockZipSources.mockReset();
  mockPrepare.mockReset();
  mockUpload.mockResolvedValue(saved);
  mockGetJob.mockResolvedValue({
    ok: true,
    job: { id: "job-1", status: "COMPLETED", attemptCount: 1, errorCode: null, errorMessage: null },
  });
  mockPrepare.mockImplementation(async (source: BatchSource) => new File(["zip"], source.name));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("BatchUploadPanel", () => {
  it("saves each of 20 cases exactly once with unique keys and no shared policy", async () => {
    mockZipSources.mockReturnValue(
      validSources(Array.from({ length: 20 }, (_, i) => `case-${i + 1}`)),
    );
    render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={vi.fn()} />);
    selectZipFiles(20);
    await waitFor(() => expect(screen.getByText("Saved: 0")).toBeInTheDocument());
    startBatch();
    await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(20));
    await waitFor(() => expect(screen.getByText("Saved: 20")).toBeInTheDocument());
    const keys = mockUpload.mock.calls.map(
      (call) => (call[1] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(new Set(keys).size).toBe(20);
    for (const call of mockUpload.mock.calls) {
      expect((call[0] as { policyNumber?: string }).policyNumber).toBeUndefined();
      expect((call[1] as { duplicateAction?: string }).duplicateAction).toBe("REJECT");
    }
  });

  it("keeps an invalid row in the report and continues saving the others", async () => {
    mockZipSources.mockReturnValue([
      { id: "bad", name: "notes.txt", error: "Not a ZIP file." },
      ...validSources(["good-1", "good-2"]),
    ]);
    const onSaved = vi.fn();
    render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={onSaved} />);
    selectZipFiles(3);
    startBatch();
    await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Saved: 2")).toBeInTheDocument();
    expect(screen.getByText("Failed: 1")).toBeInTheDocument();
    expect(screen.getByText("Not a ZIP file.")).toBeInTheDocument();
    // The invalid row is never uploaded (prepareSource is only called for the 2 valid rows).
    expect(mockPrepare).toHaveBeenCalledTimes(2);
  });

  it("offers Skip and Keep both for duplicates, with a fresh key for Keep both", async () => {
    mockZipSources.mockReturnValue(validSources(["dup-case"]));
    mockUpload.mockRejectedValueOnce(duplicateEref).mockResolvedValue(saved);
    const onSaved = vi.fn();
    render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={onSaved} />);
    selectZipFiles(1);
    startBatch();
    await waitFor(() => expect(screen.getByText("Duplicate")).toBeInTheDocument());
    expect(screen.getByText("Awaiting decision: 1")).toBeInTheDocument();
    const firstKey = (mockUpload.mock.calls[0][1] as { idempotencyKey: string }).idempotencyKey;

    fireEvent.click(screen.getByRole("button", { name: "Keep both" }));
    await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(2));
    const second = mockUpload.mock.calls[1][1] as {
      idempotencyKey: string;
      duplicateAction: string;
    };
    expect(second.duplicateAction).toBe("KEEP_BOTH");
    expect(second.idempotencyKey).not.toBe(firstKey);
    await waitFor(() => expect(screen.getByText("Saved: 1")).toBeInTheDocument());
  });

  it("marks a skipped duplicate without uploading it again", async () => {
    mockZipSources.mockReturnValue(validSources(["dup-case"]));
    mockUpload.mockRejectedValueOnce(duplicateEref);
    render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={vi.fn()} />);
    selectZipFiles(1);
    startBatch();
    await waitFor(() => expect(screen.getByText("Duplicate")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(screen.getByText("Skipped: 1")).toBeInTheDocument();
    expect(screen.getByText("Awaiting decision: 0")).toBeInTheDocument();
    expect(mockUpload).toHaveBeenCalledTimes(1); // no extra upload on skip
  });

  it("retries only failed items using their original idempotency key", async () => {
    mockZipSources.mockReturnValue(validSources(["case-a", "case-b"]));
    // case-a fails on the network, case-b saves; the retry saves case-a.
    mockUpload.mockRejectedValueOnce(networkError).mockResolvedValue(saved);
    const onSaved = vi.fn();
    render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={onSaved} />);
    selectZipFiles(2);
    startBatch();
    await waitFor(() => expect(screen.getByText("Failed: 1")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("Saved: 1")).toBeInTheDocument());
    const keyA = (mockUpload.mock.calls[0][1] as { idempotencyKey: string }).idempotencyKey;

    fireEvent.click(screen.getByRole("button", { name: "Retry failed" }));
    await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(3));
    const retried = mockUpload.mock.calls[2];
    expect((retried[0] as { file: File }).file.name).toBe("case-a");
    expect((retried[1] as { idempotencyKey: string }).idempotencyKey).toBe(keyA);
    // case-b (saved) was not re-uploaded: only 3 calls total, onSaved fired for a and b.
    expect(mockUpload).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
  });

  it("keeps a case Saved when OCR processing fails and never re-uploads it on retry", async () => {
    mockZipSources.mockReturnValue(validSources(["proc-case"]));
    mockUpload.mockResolvedValue({ posRecordId: "pos-1", jobId: "job-1" });
    mockGetJob.mockResolvedValue({
      ok: true,
      job: {
        id: "job-1",
        status: "FAILED",
        attemptCount: 2,
        errorCode: "OCR_TIMEOUT",
        errorMessage: "timed out",
      },
    });
    const onProcessingCompleted = vi.fn();
    render(
      <BatchUploadPanel
        onUnauthorized={vi.fn()}
        onSaved={vi.fn()}
        onProcessingCompleted={onProcessingCompleted}
      />,
    );
    selectZipFiles(1);
    startBatch();
    await waitFor(() => expect(mockGetJob).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onProcessingCompleted).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Saved: 1")).toBeInTheDocument();
    expect(screen.getByText("Failed: 0")).toBeInTheDocument();
    expect(screen.getByText(/OCR_TIMEOUT/)).toBeInTheDocument();
    // Retry failed must not re-upload a saved-but-processing-failed record.
    fireEvent.click(screen.getByRole("button", { name: "Retry failed" }));
    expect(mockUpload).toHaveBeenCalledTimes(1);
  });

  it("signals the parent on a 401 while the batch is running", async () => {
    mockZipSources.mockReturnValue(validSources(["case-a"]));
    mockUpload.mockRejectedValue({
      status: 401,
      code: "UNAUTHORIZED",
      title: "Unauthorized",
      detail: "",
    });
    const onUnauthorized = vi.fn();
    render(<BatchUploadPanel onUnauthorized={onUnauthorized} onSaved={vi.fn()} />);
    selectZipFiles(1);
    startBatch();
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });

  it("aborts in-flight requests when unmounted mid-upload", async () => {
    mockZipSources.mockReturnValue(validSources(["case-a"]));
    let capturedSignal: AbortSignal | undefined;
    mockUpload.mockImplementation(
      (options) =>
        new Promise(() => {
          capturedSignal = options.signal;
        }),
    );
    const { unmount } = render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={vi.fn()} />);
    selectZipFiles(1);
    startBatch();
    await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(1));
    expect(capturedSignal?.aborted).toBe(false);
    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("guards against a synchronous double start (single save per item)", async () => {
    mockZipSources.mockReturnValue(validSources(["case-a"]));
    mockUpload.mockReturnValue(new Promise(() => {})); // never settles: run stays active
    render(<BatchUploadPanel onUnauthorized={vi.fn()} onSaved={vi.fn()} />);
    selectZipFiles(1);
    const startButton = screen.getByRole("button", { name: "Start batch" });
    fireEvent.click(startButton);
    fireEvent.click(startButton);
    await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(1));
    // A second batch cannot overlap the first (button disabled while running).
    expect(startButton).toBeDisabled();
  });
});

it("continues polling a running job until it completes", async () => {
  vi.useFakeTimers();
  mockZipSources.mockReturnValue(validSources(["processing-case"]));
  mockUpload.mockResolvedValue({ posRecordId: "pos-1", jobId: "job-1" });
  mockGetJob
    .mockResolvedValueOnce({
      ok: true,
      job: {
        id: "job-1",
        status: "RUNNING",
        attemptCount: 1,
        errorCode: null,
        errorMessage: null,
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      job: {
        id: "job-1",
        status: "COMPLETED",
        attemptCount: 1,
        errorCode: null,
        errorMessage: null,
      },
    });
  const completed = vi.fn();
  render(
    <BatchUploadPanel
      onUnauthorized={vi.fn()}
      onSaved={vi.fn()}
      onProcessingCompleted={completed}
    />,
  );
  selectZipFiles();
  await act(async () => {
    startBatch();
  });
  expect(mockGetJob).toHaveBeenCalledTimes(1);
  expect(completed).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(mockGetJob).toHaveBeenCalledTimes(2);
  expect(completed).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Processing complete")).toBeInTheDocument();
  expect(screen.getByText("Saved: 1")).toBeInTheDocument();
});

it("bounds polling even when every job request throws", async () => {
  vi.useFakeTimers();
  mockZipSources.mockReturnValue(validSources(["offline-job"]));
  mockUpload.mockResolvedValue({ posRecordId: "pos-1", jobId: "job-1" });
  mockGetJob.mockRejectedValue(new Error("offline"));
  const completed = vi.fn();
  render(
    <BatchUploadPanel
      onUnauthorized={vi.fn()}
      onSaved={vi.fn()}
      onProcessingCompleted={completed}
    />,
  );
  selectZipFiles();
  await act(async () => {
    startBatch();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300001);
  });
  expect(screen.getByText(/Processing is still running/)).toBeInTheDocument();
  expect(completed).toHaveBeenCalledTimes(1);
  const count = mockGetJob.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10000);
  });
  expect(mockGetJob).toHaveBeenCalledTimes(count);
  expect(screen.getByText("Saved: 1")).toBeInTheDocument();
});
