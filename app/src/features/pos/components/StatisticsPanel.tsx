/**
 * Plain-language summary of how many document folders have been saved.
 *
 * The wording is deliberately free of backend vocabulary: no job queues, no
 * optical character recognition, no idempotency keys.
 */
import { useEffect, useState } from "react";
import { type ApiError, getPosRecordStatistics, type PosRecordStatistics } from "../api";

interface Props {
  onUnauthorized: () => void;
  /** Bumped by the parent whenever a folder may have been added, changed or removed. */
  refreshToken: number;
}

const COUNT_NOTE =
  "Folders that are still being processed, and extra copies you asked to keep, are counted here. Deleted folders are not counted.";

export default function StatisticsPanel({ onUnauthorized, refreshToken }: Props) {
  const [statistics, setStatistics] = useState<PosRecordStatistics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  // Manual refresh only: a folder may still be settling, and polling forever
  // would keep hitting the backend while nobody is looking.
  const [manualToken, setManualToken] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    const load = async () => {
      setLoading(true);
      setError(null);
      const outcome = await getPosRecordStatistics(controller.signal);
      // Drop stale responses and never touch state after unmount.
      if (!active) return;
      setLoading(false);
      if (outcome.ok) {
        setStatistics(outcome.statistics);
      } else if (outcome.error.status === 401) {
        onUnauthorized();
      } else {
        setError(outcome.error);
        setStatistics(null);
      }
    };

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshToken, manualToken, onUnauthorized]);

  const rows = [...(statistics?.byConsultant ?? [])].sort(
    (a, b) => b.folderCount - a.folderCount || a.consultantName.localeCompare(b.consultantName),
  );

  return (
    <section
      className="rounded border border-stone-300 bg-white p-4 dark:bg-slate-800"
      aria-busy={loading}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Folder summary</h2>
        <button
          type="button"
          onClick={() => setManualToken((token) => token + 1)}
          disabled={loading}
          className="rounded border border-stone-400 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-60 dark:hover:bg-slate-700"
        >
          Refresh counts
        </button>
      </div>

      <div className="mt-2" aria-live="polite">
        {loading ? (
          <p role="status">Counting saved folders…</p>
        ) : error ? (
          <div role="alert">
            <p className="font-semibold">{error.title}</p>
            {error.detail ? <p>{error.detail}</p> : null}
            <button
              type="button"
              onClick={() => setManualToken((token) => token + 1)}
              className="mt-2 rounded bg-stone-700 px-3 py-1.5 text-sm text-white hover:bg-stone-600 dark:bg-slate-600"
            >
              Retry
            </button>
          </div>
        ) : statistics ? (
          <>
            <p className="text-sm">
              <span className="font-semibold">Folders saved</span>:{" "}
              <span className="font-semibold">{statistics.totalFolders}</span>
            </p>
            <p className="text-sm opacity-80">
              Not assigned to a rep yet: {statistics.unassignedFolders}
            </p>
            <table className="mt-3 w-full text-left text-sm">
              <caption className="sr-only">Folders saved by rep</caption>
              <thead>
                <tr>
                  <th scope="col" className="py-1 pr-4 font-medium">
                    Rep
                  </th>
                  <th scope="col" className="py-1 font-medium">
                    Folders
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={2} className="py-1">
                      No folders yet.
                    </td>
                  </tr>
                ) : (
                  rows.map((row) => (
                    <tr key={`${row.consultantName}-${row.folderCount}`}>
                      <td className="py-1 pr-4">{row.consultantName || "(no rep named)"}</td>
                      <td className="py-1">{row.folderCount}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            <p className="mt-3 text-xs opacity-70">{COUNT_NOTE}</p>
          </>
        ) : null}
      </div>
    </section>
  );
}
