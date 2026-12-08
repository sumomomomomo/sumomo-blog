/// <reference types="@testing-library/jest-dom/vitest" />
/**
 * StatisticsPanel behaviour: plain-language counts, refresh wiring, stale
 * response protection and 401 handling. The API module is mocked at the
 * boundary, so nothing here touches a real backend.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiError, PosRecordStatistics } from "../api";
import StatisticsPanel from "./StatisticsPanel";

const api = await import("../api");

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, getPosRecordStatistics: vi.fn() };
});

const mockStatistics = vi.mocked(api.getPosRecordStatistics);

type StatisticsOutcome = Awaited<ReturnType<typeof api.getPosRecordStatistics>>;

/** Deferred the tests can settle by hand; a plain function type keeps TS happy. */
function deferred() {
  let settle: (value: StatisticsOutcome) => void = () => {};
  const promise = new Promise<StatisticsOutcome>((resolve) => {
    settle = resolve;
  });
  return { promise, settle: (value: StatisticsOutcome) => settle(value) };
}

function statistics(
  total: number,
  overrides: Partial<PosRecordStatistics> = {},
): PosRecordStatistics {
  return {
    totalFolders: total,
    unassignedFolders: 1,
    byConsultant: [
      { consultantName: "Ada", folderCount: total - 1 },
      { consultantName: "Grace", folderCount: 1 },
    ],
    ...overrides,
  };
}

function loaded(statistics: PosRecordStatistics): { ok: true; statistics: PosRecordStatistics } {
  return { ok: true, statistics };
}

function failure(status: number): { ok: false; error: ApiError } {
  return {
    ok: false,
    error: { status, code: "boom", title: "Could not load counts", detail: "Try again." },
  };
}

const onUnauthorized = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mockStatistics.mockResolvedValue(loaded(statistics(8)));
});

afterEach(() => {
  cleanup();
});

describe("StatisticsPanel", () => {
  it("shows a loading message and then the counts in plain language", async () => {
    const first = deferred();
    mockStatistics.mockReturnValue(first.promise);

    render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    expect(screen.getByText("Counting saved folders…")).toBeInTheDocument();

    first.settle(loaded(statistics(12)));
    expect(await screen.findByText("Folders saved")).toBeInTheDocument();
    expect(screen.getByText("12", { selector: "span" })).toBeInTheDocument();
    expect(screen.getByText("Not assigned to a rep yet: 1")).toBeInTheDocument();
    expect(screen.getByRole("table", { hidden: true })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Ada" })).toBeInTheDocument();
    expect(screen.queryByText(/idempotency|OCR|queue|backend/i)).not.toBeInTheDocument();
  });

  it("explains pending and retained copies without backend jargon", async () => {
    render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    expect(await screen.findByText(/still being processed/i)).toBeInTheDocument();
    expect(screen.getByText(/Deleted folders are not counted/i)).toBeInTheDocument();
  });

  it("shows a friendly empty state when no folders are saved", async () => {
    mockStatistics.mockResolvedValue(
      loaded(statistics(0, { unassignedFolders: 0, byConsultant: [] })),
    );
    render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    expect(await screen.findByText("No folders yet.")).toBeInTheDocument();
  });

  it("re-reads the counts when refreshToken changes", async () => {
    const view = render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={1} />);
    await waitFor(() => expect(mockStatistics).toHaveBeenCalledTimes(1));

    mockStatistics.mockResolvedValue(
      loaded(statistics(20, { unassignedFolders: 0, byConsultant: [] })),
    );
    view.rerender(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={2} />);

    expect(await screen.findByText("20", { selector: "span" })).toBeInTheDocument();
    await waitFor(() => expect(mockStatistics).toHaveBeenCalledTimes(2));
    expect(mockStatistics).toHaveBeenLastCalledWith(expect.any(AbortSignal));
  });

  it("re-reads on a manual refresh click so a still-settling folder appears", async () => {
    render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    await screen.findByText("Folders saved");

    mockStatistics.mockResolvedValue(
      loaded(statistics(9, { unassignedFolders: 0, byConsultant: [] })),
    );
    await userEvent.click(screen.getByRole("button", { name: "Refresh counts" }));

    expect(await screen.findByText("9", { selector: "span" })).toBeInTheDocument();
    expect(mockStatistics).toHaveBeenCalledTimes(2);
  });

  it("shows an error with a retry that fetches again", async () => {
    mockStatistics.mockResolvedValueOnce(failure(503));
    render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    expect(await screen.findByText("Could not load counts")).toBeInTheDocument();
    expect(screen.getByText("Try again.")).toBeInTheDocument();
    expect(screen.queryByText("Folders saved")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Folders saved")).toBeInTheDocument();
    expect(mockStatistics).toHaveBeenCalledTimes(2);
  });

  it("delegates to onUnauthorized on a 401 instead of showing private counts", async () => {
    mockStatistics.mockResolvedValue(failure(401));
    render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Folders saved")).not.toBeInTheDocument();
  });

  it("ignores a stale response from an aborted request", async () => {
    const stale = deferred();
    mockStatistics.mockReturnValueOnce(stale.promise);

    const view = render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    await waitFor(() => expect(mockStatistics).toHaveBeenCalledTimes(1));

    // The refresh token changes while the first response is still in flight.
    mockStatistics.mockResolvedValue(
      loaded(statistics(30, { unassignedFolders: 0, byConsultant: [] })),
    );
    view.rerender(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={1} />);
    expect(await screen.findByText("30", { selector: "span" })).toBeInTheDocument();

    // The abandoned request lands late and must not overwrite the newer counts.
    stale.settle(loaded(statistics(99, { unassignedFolders: 0, byConsultant: [] })));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("30", { selector: "span" })).toBeInTheDocument();
    expect(screen.queryByText("99", { selector: "span" })).not.toBeInTheDocument();
  });

  it("aborts an in-flight request on unmount", async () => {
    mockStatistics.mockReturnValue(new Promise(() => {}));
    const view = render(<StatisticsPanel onUnauthorized={onUnauthorized} refreshToken={0} />);
    await waitFor(() => expect(mockStatistics).toHaveBeenCalledTimes(1));
    const signal = mockStatistics.mock.calls[0][0] as AbortSignal;

    view.unmount();
    await waitFor(() => expect(signal.aborted).toBe(true));
  });
});
