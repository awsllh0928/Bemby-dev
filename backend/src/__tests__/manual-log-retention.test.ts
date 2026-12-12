vi.mock("../jobs/runner", () => ({ runJob: vi.fn() }));
vi.mock("../jobs/embywatch", () => ({ testEmbyConnection: vi.fn() }));
vi.mock("../jobs/cancellation", () => ({
  registerJob: vi.fn().mockImplementation(() => new AbortController().signal),
  unregisterJob: vi.fn(),
  registerLiveDetail: vi.fn(),
  clearLiveDetail: vi.fn(),
}));
vi.mock("../jobs/notify", () => ({
  notifyJobEvent: vi.fn(),
  buildSuccessMessage: vi.fn(),
  buildFailureMessage: vi.fn(),
}));
vi.mock("../scheduler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scheduler")>();
  return {
    ...actual,
    refreshScheduler: vi.fn(),
    // Keep the real cleanup, but observe that the manual route actually invokes it.
    purgeOldLogs: vi.fn(actual.purgeOldLogs),
  };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jobsRouter from "../routes/jobs";
import { runJob } from "../jobs/runner";
import { clearLiveDetail, unregisterJob } from "../jobs/cancellation";
import { purgeOldLogs } from "../scheduler";
import type { JobLogDoc } from "../db/types";
import { dump, insert, jobDoc, logDoc, syncCounter, useTestDb } from "./helpers/db";
import { waitUntil } from "./helpers/async";

useTestDb();

function routeHandler() {
  const layer = (jobsRouter as any).stack.find(
    (entry: any) => entry.route?.path === "/:id/run" && entry.route.methods.post,
  );
  if (!layer) throw new Error("No POST /:id/run route registered");
  return layer.route.stack[0].handle as (req: any, res: any) => Promise<void>;
}

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (statusCode: number) => { res.statusCode = statusCode; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  return res;
}

function deferredRun() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const runManually = routeHandler();

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(runJob).mockReset();
  await insert("jobs", [jobDoc({ _id: 1, job_type: "embywatch", account_id: null, enabled: 0 })]);
  await insert("job_logs", [
    ...Array.from({ length: 30 }, (_, i) => logDoc({
      _id: i + 1,
      job_id: 2,
      ran_at: new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString(),
      status: i % 2 ? "failed" : "success",
    })),
    logDoc({ _id: 31, job_id: 3, ran_at: "2023-01-01T00:00:00.000Z", status: "running" }),
  ]);
  await syncCounter("job_logs", 31);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("manual job log retention", () => {
  it.each(["success", "failure", "cancelled"] as const)("enforces the cap immediately after a manual run ends with %s", async (outcome) => {
    const run = deferredRun();
    vi.mocked(runJob).mockReturnValueOnce(run.promise);
    const res = makeRes();

    await runManually({ params: { id: "1" } }, res);

    expect(res.statusCode).toBe(200);
    const logId = res.body.logId as number;
    expect(logId).toBe(32);
    expect(vi.mocked(runJob)).toHaveBeenCalledTimes(1);
    const during = await dump<JobLogDoc>("job_logs");
    expect(during).toHaveLength(32);
    expect(during.find((row) => row._id === logId)?.status).toBe("running");
    expect(purgeOldLogs).not.toHaveBeenCalled();

    if (outcome === "success") run.resolve();
    else run.reject(new Error(outcome === "cancelled" ? "Job cancelled" : "manual failure"));

    await waitUntil(async () => {
      const rows = await dump<JobLogDoc>("job_logs");
      return rows.length === 31 && rows.find((row) => row._id === logId)?.status ===
        (outcome === "success" ? "success" : "failed");
    }, "手动任务结束后立即执行30条保留上限");
    await waitUntil(
      () => vi.mocked(unregisterJob).mock.calls.some(([id]) => id === logId) &&
        vi.mocked(clearLiveDetail).mock.calls.some(([id]) => id === logId),
      "手动任务运行状态与实时日志清理",
    );

    const left = await dump<JobLogDoc>("job_logs");
    expect(purgeOldLogs).toHaveBeenCalledTimes(1);
    expect(left.filter((row) => row.status !== "running")).toHaveLength(30);
    expect(left.find((row) => row._id === 31)?.status).toBe("running");
    expect(left.some((row) => row._id === 1)).toBe(false);
    expect(left.find((row) => row._id === logId)?.source).toBe("manual");
    if (outcome === "cancelled") {
      expect(left.find((row) => row._id === logId)?.message).toBe("Cancelled");
    }
  });

  it("handles a cleanup failure without undoing a successful manual run or leaking run state", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(purgeOldLogs).mockRejectedValueOnce(new Error("retention delete failed"));
    const run = deferredRun();
    vi.mocked(runJob).mockReturnValueOnce(run.promise);
    const res = makeRes();
    await runManually({ params: { id: "1" } }, res);
    const logId = res.body.logId as number;

    run.resolve();

    await waitUntil(() => error.mock.calls.length + warn.mock.calls.length > 0, "清理失败已记录");
    await waitUntil(
      () => vi.mocked(unregisterJob).mock.calls.some(([id]) => id === logId) &&
        vi.mocked(clearLiveDetail).mock.calls.some(([id]) => id === logId),
      "清理失败仍释放手动任务运行状态",
    );
    const rows = await dump<JobLogDoc>("job_logs");
    expect(purgeOldLogs).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(rows.find((row) => row._id === logId)?.status).toBe("success");
    expect(rows.find((row) => row._id === 31)?.status).toBe("running");
  });
});
