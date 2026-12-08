/// <reference types="@testing-library/jest-dom/vitest" />
/**
 * Focused tests for the batch-saving API additions: the optional replay-safe
 * upload options (Idempotency-Key header + duplicateAction field) and the
 * folder-summary statistics call. Kept separate from the large application
 * test file so the existing suites stay untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPosRecordStatistics, UploadCancelledError, uploadZip } from "./api";

// --- Minimal XMLHttpRequest stand-in (records calls, tests drive the result) ---

class FakeXhr {
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: FormData | null = null;
  status = 0;
  response: unknown = null;
  withCredentials = false;
  responseType = "";
  upload: {
    onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void;
  } = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body?: FormData) {
    this.body = body ?? null;
  }
  abort() {
    this.onabort?.();
  }
  succeed(posRecordId = "rec-1", jobId = "job-1") {
    this.status = 202;
    this.response = { posRecordId, jobId };
    this.onload?.();
  }
}

let created: FakeXhr[] = [];

function fakeFile(): File {
  return new File(["zip-bytes"], "folder.zip", { type: "application/zip" });
}

function accept(xhr: FakeXhr, posRecordId?: string, jobId?: string) {
  if (xhr.status === 0) xhr.succeed(posRecordId, jobId);
}

beforeEach(() => {
  created = [];
  class TrackedXhr extends FakeXhr {
    constructor() {
      super();
      created.push(this);
    }
  }
  vi.stubGlobal("XMLHttpRequest", TrackedXhr);
  document.cookie = "XSRF-TOKEN=test-xsrf-token";
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = "XSRF-TOKEN=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
});

function onlyHeader(xhr: FakeXhr, name: string) {
  return xhr.headers[name];
}

describe("uploadZip legacy compatibility", () => {
  it("sends no Idempotency-Key header and no duplicateAction field when called the old way", async () => {
    const controller = new AbortController();
    const pending = uploadZip({ file: fakeFile(), policyNumber: "P1", signal: controller.signal });
    const xhr = created[0];
    accept(xhr);

    await expect(pending).resolves.toEqual({ posRecordId: "rec-1", jobId: "job-1" });
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/v1/pos-records");
    expect(onlyHeader(xhr, "Idempotency-Key")).toBeUndefined();
    expect(xhr.body?.get("duplicateAction")).toBeNull();
    expect(xhr.body?.get("policyNumber")).toBe("P1");
  });

  it("keeps credentials and the fresh CSRF header intact", async () => {
    const controller = new AbortController();
    const pending = uploadZip({ file: fakeFile(), signal: controller.signal });
    const xhr = created[0];
    accept(xhr);
    await pending;

    expect(xhr.withCredentials).toBe(true);
    expect(xhr.responseType).toBe("json");
    expect(onlyHeader(xhr, "X-XSRF-TOKEN")).toBe("test-xsrf-token");
  });

  it("still rejects with an UploadCancelledError when the signal aborts", async () => {
    const controller = new AbortController();
    const pending = uploadZip({ file: fakeFile(), signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(UploadCancelledError);
  });

  it("still parses RFC 7807 bodies for duplicate rejections", async () => {
    const controller = new AbortController();
    const pending = uploadZip({ file: fakeFile(), signal: controller.signal });
    const xhr = created[0];
    xhr.status = 409;
    xhr.response = {
      code: "duplicate_exists",
      title: "Already saved",
      detail: "Folder already saved.",
    };
    xhr.onload?.();

    await expect(pending).rejects.toMatchObject({ status: 409, code: "duplicate_exists" });
  });
});

describe("uploadZip batch options", () => {
  it("sets the Idempotency-Key header only when a key is supplied", async () => {
    const controller = new AbortController();
    const pending = uploadZip(
      { file: fakeFile(), signal: controller.signal },
      { idempotencyKey: "key-123" },
    );
    const xhr = created[0];
    accept(xhr);
    await pending;

    expect(onlyHeader(xhr, "Idempotency-Key")).toBe("key-123");
  });

  it("omits the Idempotency-Key header when options carry only a duplicateAction", async () => {
    const controller = new AbortController();
    const pending = uploadZip(
      { file: fakeFile(), signal: controller.signal },
      { duplicateAction: "KEEP_BOTH" },
    );
    const xhr = created[0];
    accept(xhr);
    await pending;

    expect(onlyHeader(xhr, "Idempotency-Key")).toBeUndefined();
    expect(xhr.body?.get("duplicateAction")).toBe("KEEP_BOTH");
  });

  it("defaults duplicateAction to REJECT when options are supplied", async () => {
    const controller = new AbortController();
    const pending = uploadZip({ file: fakeFile(), signal: controller.signal }, {});
    const xhr = created[0];
    accept(xhr);
    await pending;

    expect(xhr.body?.get("duplicateAction")).toBe("REJECT");
  });

  it("sends both the key and KEEP_BOTH for a retained copy", async () => {
    const controller = new AbortController();
    const pending = uploadZip(
      { file: fakeFile(), policyNumber: "P9", signal: controller.signal },
      { idempotencyKey: "key-9", duplicateAction: "KEEP_BOTH" },
    );
    const xhr = created[0];
    accept(xhr, "rec-9", "job-9");
    await expect(pending).resolves.toEqual({ posRecordId: "rec-9", jobId: "job-9" });

    expect(onlyHeader(xhr, "Idempotency-Key")).toBe("key-9");
    expect(xhr.body?.get("duplicateAction")).toBe("KEEP_BOTH");
    expect(xhr.body?.get("policyNumber")).toBe("P9");
    expect(xhr.body?.get("file")).toBeInstanceOf(File);
  });
});

// --- Statistics ---

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe("getPosRecordStatistics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests the relative statistics URL with session credentials and no cache", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        totalFolders: 7,
        unassignedFolders: 2,
        byConsultant: [
          { consultantName: "Ada", folderCount: 5 },
          { consultantName: "Ada L.", folderCount: 2 },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const outcome = await getPosRecordStatistics(controller.signal);

    expect(outcome).toEqual({
      ok: true,
      statistics: {
        totalFolders: 7,
        unassignedFolders: 2,
        byConsultant: [
          { consultantName: "Ada", folderCount: 5 },
          { consultantName: "Ada L.", folderCount: 2 },
        ],
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/pos-records/statistics",
      expect.objectContaining({
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      }),
    );
  });

  it("works without a signal and tolerates a missing or malformed consultant list", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(200, { totalFolders: 3, byConsultant: [{ folderCount: 4 }, null] }),
        ),
    );

    const outcome = await getPosRecordStatistics();

    expect(outcome).toEqual({
      ok: true,
      statistics: { totalFolders: 3, unassignedFolders: 0, byConsultant: [] },
    });
  });

  it("passes a 401 back so callers can clear private UI", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse(401, { code: "unauthorized", detail: "Sign in again" })),
    );

    const outcome = await getPosRecordStatistics();

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.status).toBe(401);
      expect(outcome.error.detail).toBe("Sign in again");
    }
  });

  it("maps an unreachable backend to the shared network error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const outcome = await getPosRecordStatistics();

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("network_error");
  });
});
