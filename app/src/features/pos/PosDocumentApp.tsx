import { useCallback, useEffect, useState } from "react";
import {
  type ApiError,
  type CurrentUser,
  getCurrentUser,
  getRecord,
  getRecordDocuments,
  logout,
  networkError,
  type PosRecordDetail,
} from "./api";
import BatchUploadPanel from "./components/BatchUploadPanel";
import RecordDetail from "./components/RecordDetail";
import SearchPanel from "./components/SearchPanel";
import StatisticsPanel from "./components/StatisticsPanel";
import UploadPanel from "./components/UploadPanel";

export type AuthState = "LOADING" | "SIGNED_OUT" | "SIGNED_IN" | "BACKEND_UNAVAILABLE";

const SIGN_IN_URL = "/api/v1/oauth2/authorization/google";

function ErrorBanner({ error }: { error: ApiError }) {
  return (
    <div
      role="alert"
      className="mb-4 rounded border border-red-400 bg-red-50 p-3 text-sm dark:bg-red-950"
    >
      <p className="font-semibold">{error.title}</p>
      {error.detail ? <p>{error.detail}</p> : null}
      <p className="text-xs opacity-70">
        Status: {error.status} · Code: {error.code}
      </p>
    </div>
  );
}

/**
 * Sign-in button that disables itself after the first click to prevent a
 * double-click race: two rapid requests to /oauth2/authorization/google
 * overwrite the OAuth2 state in the session, causing the callback to fail
 * because the browser follows the first redirect (with the now-stale state).
 */
function SignInButton() {
  const [clicked, setClicked] = useState(false);

  const handleClick = () => {
    if (clicked) return;
    setClicked(true);
    window.location.href = SIGN_IN_URL;
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={clicked}
      className="inline-block rounded bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-500 disabled:opacity-60 disabled:cursor-wait"
    >
      {clicked ? "Redirecting…" : "Sign in with Google"}
    </button>
  );
}

export default function PosDocumentApp() {
  const [authState, setAuthState] = useState<AuthState>("LOADING");
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [loginFailed, setLoginFailed] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<PosRecordDetail | null>(null);
  // Bumped after any mutation so the SearchPanel re-runs its last submitted search.
  const [searchRefreshToken, setSearchRefreshToken] = useState(0);

  // Detect OAuth login failure redirect from the backend.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("error") === "login_failed") {
      setLoginFailed(true);
      // Clean the URL so a refresh doesn't re-show the error.
      const url = new URL(window.location.href);
      url.searchParams.delete("error");
      window.history.replaceState({}, "", url.toString());
    }
  }, []);

  const refreshSearch = useCallback(() => {
    setSearchRefreshToken((token) => token + 1);
  }, []);

  const isReviewer = user?.roles.includes("REVIEWER") ?? false;

  const loadCurrentUser = useCallback(async () => {
    setAuthState("LOADING");
    const outcome = await getCurrentUser();
    if (outcome.ok) {
      setUser(outcome.user);
      setLoadError(null);
      setAuthState("SIGNED_IN");
    } else if (outcome.error.status === 401) {
      setUser(null);
      setLoadError(null);
      setAuthState("SIGNED_OUT");
    } else {
      setUser(null);
      setLoadError(outcome.error);
      setAuthState("BACKEND_UNAVAILABLE");
    }
  }, []);

  useEffect(() => {
    void loadCurrentUser();
  }, [loadCurrentUser]);

  /** Clear all POS data from React memory (logout or 401). */
  const clearData = useCallback(() => {
    setUser(null);
    setSelectedRecord(null);
    setLoadError(null);
    setLoginFailed(false);
  }, []);

  const handleLogout = useCallback(async () => {
    await logout();
    clearData();
    setAuthState("SIGNED_OUT");
  }, [clearData]);

  /** Clear visible data and return to the signed-out screen on any 401. */
  const handleUnauthorized = useCallback(() => {
    clearData();
    setAuthState("SIGNED_OUT");
  }, [clearData]);

  /** Load record + documents when an ingestion job completes. */
  const loadRecordWithDocuments = useCallback(
    async (posRecordId: string) => {
      const recordOutcome = await getRecord(posRecordId);
      if (!recordOutcome.ok) {
        if (recordOutcome.error.status === 401) handleUnauthorized();
        if (recordOutcome.error.status === 404) setSelectedRecord(null);
        return;
      }
      const docsOutcome = await getRecordDocuments(posRecordId);
      if (!docsOutcome.ok) {
        if (docsOutcome.error.status === 401) handleUnauthorized();
        return;
      }
      setSelectedRecord({
        ...recordOutcome.record,
        documents: docsOutcome.documents,
      });
    },
    [handleUnauthorized],
  );

  /** Load record + documents when an ingestion job completes, and refresh search. */
  const handleUploadCompleted = useCallback(
    (posRecordId: string) => {
      void loadRecordWithDocuments(posRecordId);
      refreshSearch();
    },
    [loadRecordWithDocuments, refreshSearch],
  );

  /** Replace the selected record after an edit/verify and refresh search. */
  const handleRecordUpdated = useCallback(
    (record: PosRecordDetail) => {
      setSelectedRecord((current) =>
        current?.id === record.id ? { ...record, documents: current.documents } : current,
      );
      refreshSearch();
    },
    [refreshSearch],
  );

  /** Clear the selection after a delete and refresh search. */
  const handleDeleted = useCallback(() => {
    setSelectedRecord(null);
    refreshSearch();
  }, [refreshSearch]);

  if (authState === "LOADING") {
    return (
      <section
        className="rounded border border-stone-300 bg-white p-6 dark:bg-slate-800"
        aria-busy="true"
      >
        <p>Checking your session…</p>
      </section>
    );
  }

  if (authState === "BACKEND_UNAVAILABLE") {
    return (
      <section className="rounded border border-stone-300 bg-white p-6 dark:bg-slate-800">
        <ErrorBanner error={loadError ?? networkError()} />
        <button
          type="button"
          className="rounded bg-stone-700 px-4 py-2 text-white hover:bg-stone-600 dark:bg-slate-600"
          onClick={() => void loadCurrentUser()}
        >
          Retry
        </button>
      </section>
    );
  }

  if (authState === "SIGNED_OUT") {
    return (
      <section className="rounded border border-stone-300 bg-white p-6 dark:bg-slate-800">
        <h1 className="mb-2 text-xl font-semibold">POS document portal</h1>
        {loginFailed ? (
          <div
            role="alert"
            className="mb-4 rounded border border-amber-400 bg-amber-50 p-3 text-sm dark:border-amber-600 dark:bg-amber-950"
          >
            <p className="font-semibold">Sign-in failed</p>
            <p>Something went wrong during sign-in. Please try again.</p>
          </div>
        ) : (
          <p className="mb-4">Sign in to view and process POS documents.</p>
        )}
        <SignInButton />
      </section>
    );
  }

  return (
    <div className="space-y-6">
      <section className="rounded border border-stone-300 bg-white p-4 dark:bg-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-lg font-semibold">POS document portal</h1>
            <p>
              Signed in as {user?.displayName || "unknown"} ({user?.email || "unknown email"})
            </p>
            <p className="text-sm opacity-80">Roles: {user?.roles.join(", ") || "none"}</p>
          </div>
          <button
            type="button"
            className="rounded border border-stone-400 px-4 py-2 hover:bg-stone-100 dark:hover:bg-slate-700"
            onClick={() => void handleLogout()}
          >
            Log out
          </button>
        </div>
      </section>

      {/* Visible to every signed-in role. It re-reads the counts whenever the
          search refresh token is bumped (upload completed, metadata update,
          delete) and on a manual refresh, which is how a folder whose details
          are still settling gets picked up. */}
      <StatisticsPanel onUnauthorized={handleUnauthorized} refreshToken={searchRefreshToken} />

      {isReviewer ? (
        <>
          <BatchUploadPanel
            onUnauthorized={handleUnauthorized}
            onSaved={refreshSearch}
            onProcessingCompleted={refreshSearch}
          />
          <UploadPanel
            onUnauthorized={handleUnauthorized}
            onJobUpdate={() => {}}
            onCompleted={handleUploadCompleted}
          />
        </>
      ) : null}

      <SearchPanel
        isReviewer={isReviewer}
        onUnauthorized={handleUnauthorized}
        onResults={() => {}}
        onSelectRecord={loadRecordWithDocuments}
        refreshToken={searchRefreshToken}
      />

      {selectedRecord ? (
        <RecordDetail
          key={selectedRecord.id}
          record={selectedRecord}
          documents={selectedRecord.documents}
          isReviewer={isReviewer}
          onUnauthorized={handleUnauthorized}
          onRecordUpdated={handleRecordUpdated}
          onDeleted={handleDeleted}
          onReload={() => loadRecordWithDocuments(selectedRecord.id)}
        />
      ) : null}
    </div>
  );
}
