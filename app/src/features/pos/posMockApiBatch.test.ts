// @vitest-environment node
// Focused HTTP-level tests for the batch/idempotency/statistics behaviour added to the dev mock.
// Each test starts a fresh server with independent in-memory state.

import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createPosMockMiddleware } from "../../../dev/pos-mock-api.mjs";

let server: Server | undefined;
let base = "";
let cookie = "";

// Minimal valid empty ZIP (an end-of-central-directory record) and a variant with a different hash.
const CONTENT_A = Buffer.from("UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==", "base64");
const CONTENT_B = Buffer.concat([CONTENT_A, Buffer.from("X")]);

async function start(role = "REVIEWER") {
  const middleware = createPosMockMiddleware(role);
  server = createServer((req, res) =>
    middleware(req, res, () => {
      res.writeHead(404);
      res.end();
    }),
  );
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test server address");
  base = `http://127.0.0.1:${address.port}/api/v1`;
  const response = await fetch(`${base}/auth/me`);
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return response.json();
}

async function call(path: string, method = "GET", body?: unknown) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      Cookie: cookie,
      "X-XSRF-TOKEN": "local-pos-mock-csrf",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function upload(options: {
  content: Buffer;
  name?: string;
  policy?: string;
  action?: string;
  idempotencyKey?: string;
}) {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(options.content)], { type: "application/zip" }),
    options.name ?? "case.zip",
  );
  if (options.policy) form.append("policyNumber", options.policy);
  if (options.action) form.append("duplicateAction", options.action);
  const headers: Record<string, string> = { Cookie: cookie, "X-XSRF-TOKEN": "local-pos-mock-csrf" };
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  return fetch(`${base}/pos-records`, { method: "POST", headers, body: form });
}

async function statistics() {
  return (await (await call("/pos-records/statistics")).json()) as {
    totalFolders: number;
    unassignedFolders: number;
    byConsultant: { consultantName: string; folderCount: number }[];
  };
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

describe("local POS mock API batch semantics", () => {
  it("reports active-folder statistics with normalized consultant groups", async () => {
    await start();
    const stats = await statistics();
    expect(stats.totalFolders).toBe(4);
    expect(stats.unassignedFolders).toBe(0);
    // All four seeded folders share consultant "Avery Tan" -> a single normalized group.
    expect(stats.byConsultant).toEqual([{ consultantName: "Avery Tan", folderCount: 4 }]);

    // Deleted folders are excluded from the statistics.
    await call("/pos-records/11111111-1111-4111-8111-111111111111", "DELETE");
    expect((await statistics()).totalFolders).toBe(3);

    // Newly uploaded folders are counted as active.
    await upload({ content: CONTENT_A, policy: "P70007" });
    expect((await statistics()).totalFolders).toBe(4);
  });

  it("replays an accepted upload for the same Idempotency-Key without creating a folder", async () => {
    await start();
    const first = await upload({ content: CONTENT_A, name: "case.zip", idempotencyKey: "idem-1" });
    expect(first.status).toBe(202);
    const firstIds = await first.json();
    const before = await statistics();

    const replay = await upload({ content: CONTENT_A, name: "case.zip", idempotencyKey: "idem-1" });
    expect(replay.status).toBe(202);
    const replayIds = await replay.json();
    expect(replayIds.posRecordId).toBe(firstIds.posRecordId);
    expect(replayIds.jobId).toBe(firstIds.jobId);
    // No new folder was created for the replay.
    expect((await statistics()).totalFolders).toBe(before.totalFolders);
  });

  it("rejects reusing an Idempotency-Key for different content (not a duplicate code)", async () => {
    await start();
    expect((await upload({ content: CONTENT_A, idempotencyKey: "mismatch" })).status).toBe(202);
    const mismatch = await upload({ content: CONTENT_B, idempotencyKey: "mismatch" });
    expect(mismatch.status).toBe(409);
    expect((await mismatch.json()).code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("REJECTs a second folder with the same eRef by default", async () => {
    await start();
    expect((await upload({ content: CONTENT_A })).status).toBe(202);
    const duplicate = await upload({ content: CONTENT_B, name: "case.zip" });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).code).toBe("DUPLICATE_EREF_NUMBER");
  });

  it("KEEP_BOTH saves a second searchable copy of the same eRef", async () => {
    await start();
    const first = await upload({ content: CONTENT_A });
    const firstIds = await first.json();
    const eref = (await (await call(`/pos-records/${firstIds.posRecordId}`)).json())
      .erefNumber as string;

    const kept = await upload({ content: CONTENT_A, name: "case.zip", action: "KEEP_BOTH" });
    expect(kept.status).toBe(202);
    const keptIds = await kept.json();
    expect(keptIds.posRecordId).not.toBe(firstIds.posRecordId);

    const search = await (
      await call("/pos-records/search", "POST", { erefNumber: eref, fuzzyName: false })
    ).json();
    expect(search.totalElements).toBe(2);
  });
});
