vi.mock("../jobs/runner", () => ({ runJob: vi.fn() }));
vi.mock("../jobs/cancellation", () => ({
  registerJob: vi.fn(),
  unregisterJob: vi.fn(),
  registerLiveDetail: vi.fn(),
  clearLiveDetail: vi.fn(),
}));
vi.mock("../jobs/notify", () => ({
  getNotifyConfig: vi.fn().mockResolvedValue({ events: [], username: null }),
  notifyJobEvent: vi.fn(),
  sendTgNotify: vi.fn(),
  buildSuccessMessage: vi.fn(),
  buildFailureMessage: vi.fn(),
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { purgeOldLogs, DEFAULT_LOG_RETENTION_COUNT } from "../scheduler";
import { getSetting, setSetting } from "../db/repos/settings";
import { getJob } from "../db/repos/jobs";
import { bootstrapTestDb, clear, dump, insert, jobDoc, logDoc, useTestDb } from "./helpers/db";
import type { JobLogDoc } from "../db/types";
import { latestRunAt } from "../db/repos/logs";
import { Collection, FindCursor } from "mongodb";

const DAY_MS = 86_400_000;

// Retention is a row cap and the purge is a delete against the job_logs collection, so this
// seeds real rows rather than asserting against the shape of a mocked database query.
useTestDb();

const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const ids = (rows: JobLogDoc[]) => rows.map((row) => row._id).sort((a, b) => a - b);

async function logs(): Promise<JobLogDoc[]> {
  return dump<JobLogDoc>("job_logs");
}

function finishedRows(count: number): JobLogDoc[] {
  return Array.from({ length: count }, (_, i) => logDoc({
    _id: i + 1,
    job_id: (i % 4) + 1,
    ran_at: new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString(),
    status: i % 2 ? "failed" : "success",
    retired: i % 3 === 0 ? 1 : 0,
    source: i % 2 ? "manual" : "scheduler",
  }));
}

beforeEach(async () => {
  await insert("job_logs", [
    { _id: 1, job_id: 7, ran_at: iso(60 * DAY_MS), status: "success", message: "old" },
    { _id: 2, job_id: 7, ran_at: iso(2 * DAY_MS), status: "success", message: "recent" },
    { _id: 3, job_id: 8, ran_at: iso(60 * DAY_MS), status: "running", message: "in flight" },
  ]);
});

describe("purgeOldLogs — log retention", () => {
  it.each([false, true])("actually keeps 30 finished rows by default (bootstrapped=%s)", async (bootstrap) => {
    if (bootstrap) await bootstrapTestDb();
    expect(DEFAULT_LOG_RETENTION_COUNT).toBe(30);
    expect(await getSetting("log_retention_count")).toBe(bootstrap ? "30" : undefined);
    await clear("job_logs");
    await insert("job_logs", finishedRows(36));

    await purgeOldLogs();

    expect(ids(await logs())).toEqual(Array.from({ length: 30 }, (_, i) => i + 7));
  });

  it("keeps all logs when retention is 0", async () => {
    await setSetting("log_retention_count", "0");
    await purgeOldLogs();
    expect(await logs()).toHaveLength(3);
  });

  it("keeps all logs when the setting is not a number", async () => {
    await setSetting("log_retention_count", "abc");
    await purgeOldLogs();
    expect(await logs()).toHaveLength(3);
  });

  it("keeps all logs when retention is negative", async () => {
    await setSetting("log_retention_count", "-5");
    await purgeOldLogs();
    expect(await logs()).toHaveLength(3);
  });

  it("keeps only the newest N finished logs", async () => {
    await setSetting("log_retention_count", "1");
    await purgeOldLogs();

    // The 60-day-old success is past the cap; the recent success and running row remain.
    expect(ids(await logs())).toEqual([2, 3]);
  });

  it("orders by run time instead of assuming the largest id is newest", async () => {
    await clear("job_logs");
    await insert("job_logs", [
      logDoc({ _id: 999, ran_at: "2024-01-01T00:00:00.000Z" }),
      logDoc({ _id: 1, ran_at: "2024-02-01T00:00:00.000Z" }),
    ]);
    await setSetting("log_retention_count", "1");

    await purgeOldLogs();

    expect(ids(await logs())).toEqual([1]);
  });

  it("uses descending id to break ties within the same millisecond", async () => {
    await clear("job_logs");
    await insert("job_logs", [7, 2, 20, 12].map((_id) => logDoc({
      _id,
      ran_at: "2024-01-01T00:00:00.123Z",
    })));
    await setSetting("log_retention_count", "2");

    await purgeOldLogs();

    expect(ids(await logs())).toEqual([12, 20]);
  });

  it("counts every job, result, source and archived row against the same global cap", async () => {
    await clear("job_logs");
    const rows = finishedRows(6);
    await insert("job_logs", rows);
    await setSetting("log_retention_count", "3");

    await purgeOldLogs();

    const left = await logs();
    expect(ids(left)).toEqual([4, 5, 6]);
    expect(left.some((row) => row.retired === 1)).toBe(true);
    expect(new Set(left.map((row) => row.job_id)).size).toBe(3);
    expect(new Set(left.map((row) => row.status))).toEqual(new Set(["success", "failed"]));
  });

  it("neither deletes nor counts old or new running rows", async () => {
    await insert("job_logs", [
      logDoc({ _id: 4, job_id: 9, ran_at: iso(-DAY_MS), status: "running" }),
    ]);
    await setSetting("log_retention_count", "1");

    await purgeOldLogs();

    const left = await logs();
    expect(ids(left)).toEqual([2, 3, 4]);
    expect(left.filter((row) => row.status === "running")).toHaveLength(2);
    expect(left.filter((row) => row.status !== "running")).toHaveLength(1);
  });

  it("is idempotent after the cap has been applied", async () => {
    await setSetting("log_retention_count", "1");
    await purgeOldLogs();
    const first = (await logs()).sort((a, b) => a._id - b._id);

    await purgeOldLogs();

    expect((await logs()).sort((a, b) => a._id - b._id)).toEqual(first);
  });

  it("concurrent purges preserve the same newest 30 rows and all running rows", async () => {
    await clear("job_logs");
    await insert("job_logs", [
      ...finishedRows(40),
      logDoc({ _id: 41, ran_at: "2023-01-01T00:00:00.000Z", status: "running" }),
      logDoc({ _id: 42, ran_at: "2025-01-01T00:00:00.000Z", status: "running" }),
    ]);
    await setSetting("log_retention_count", "30");

    await Promise.all(Array.from({ length: 6 }, () => purgeOldLogs()));

    expect(ids(await logs())).toEqual(Array.from({ length: 32 }, (_, i) => i + 11));
  });

  it("does not miss a success when cleanup runs between reading logs and the durable stamp", async () => {
    const ranAt = "2020-01-01T00:00:00.000Z";
    await insert("jobs", [jobDoc({ _id: 99 })]);
    await insert("job_logs", [logDoc({ _id: 4, job_id: 99, ran_at: ranAt })]);
    await setSetting("log_retention_count", "1");

    const reads: string[] = [];
    const originalToArray = FindCursor.prototype.toArray;
    const originalFindOne = Collection.prototype.findOne;
    const logRead = vi.spyOn(FindCursor.prototype, "toArray").mockImplementationOnce(async function (this: FindCursor<JobLogDoc>) {
      reads.push("logs");
      await purgeOldLogs();
      reads.push("purged");
      return originalToArray.call(this);
    });
    const jobRead = vi.spyOn(Collection.prototype, "findOne").mockImplementation(function (this: Collection, ...args: any[]) {
      if (this.collectionName === "jobs") reads.push("job");
      return (originalFindOne as any).apply(this, args);
    });
    try {
      expect(await latestRunAt(99, "success")).toBe(ranAt);
      expect(reads).toEqual(["logs", "purged", "job"]);
    } finally {
      logRead.mockRestore();
      jobRead.mockRestore();
    }
  });

  it("preserves each job's latest success before deleting history without rewinding a newer stamp", async () => {
    await clear("job_logs");
    await insert("jobs", [
      jobDoc({ _id: 1 }),
      jobDoc({ _id: 2, last_success_at: "2024-01-10T00:00:00.000Z" }),
      jobDoc({ _id: 3, last_success_at: null }),
    ]);
    await insert("job_logs", [
      logDoc({ _id: 1, job_id: 1, ran_at: "2024-01-01T00:00:00.000Z" }),
      logDoc({ _id: 2, job_id: 1, ran_at: "2024-01-02T00:00:00.000Z" }),
      logDoc({ _id: 3, job_id: 1, ran_at: "2024-01-03T00:00:00.000Z", status: "failed" }),
      logDoc({ _id: 4, job_id: 2, ran_at: "2024-01-04T00:00:00.000Z" }),
      logDoc({ _id: 5, job_id: 3, ran_at: "2024-01-05T00:00:00.000Z", status: "failed" }),
      // Logs belonging to deleted jobs must not cause partial jobs to be recreated.
      logDoc({ _id: 6, job_id: 99, ran_at: "2024-01-06T00:00:00.000Z" }),
      logDoc({ _id: 7, job_id: 3, ran_at: "2024-01-07T00:00:00.000Z", status: "failed" }),
    ]);
    await setSetting("log_retention_count", "1");

    await purgeOldLogs();

    expect(ids(await logs())).toEqual([7]);
    expect((await getJob(1))?.last_success_at).toBe("2024-01-02T00:00:00.000Z");
    expect((await getJob(2))?.last_success_at).toBe("2024-01-10T00:00:00.000Z");
    expect((await getJob(3))?.last_success_at).toBeNull();
    expect(await getJob(99)).toBeNull();
  });
});
