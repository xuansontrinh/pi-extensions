import { readdir, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { cleanupHistory, expiryMarker } from "../../src/history-cleanup.js";
import { readTaskHistory } from "../../src/history-reader.js";
import { historyDirectory, type HistorySession } from "../../src/history.js";
import { DAY_MS } from "../support/history.js";
import { jsonl } from "../support/pi-events.js";
import type { ScenarioContext } from "./harness.js";
import { historyReply, useHistoryProfile, writeSyntheticHistory } from "./history-fixture.js";
import { assertSampleCount, measure } from "./measure.js";
import type { ScenarioResult } from "./report.js";

interface Settings {
  samples: number;
  size: "small" | "large";
}

type Operation = (context: ScenarioContext, settings: Settings) => Promise<void>;

const sizes = { small: 2, large: 32 };
const CALLS = 16;

export async function measureHistory(
  context: ScenarioContext,
  settings: Settings,
  {
    now,
    historyRead,
    historyWrite,
    historyCleanup,
  }: { now?: () => number; historyRead?: Operation; historyWrite?: Operation; historyCleanup?: Operation } = {},
): Promise<ScenarioResult> {
  const metrics = { historyRead: [] as number[], historyWrite: [] as number[], historyCleanup: [] as number[] };
  try {
    assertSampleCount(settings.samples);
    if (!historyRead) useHistoryProfile(context);
    const { agentDir } = context;
    const directory = historyDirectory(agentDir);
    const sessions = sizes[settings.size];
    const realWork = !historyWrite || !historyRead || !historyCleanup;
    for (let sample = 0; sample < settings.samples; sample++) {
      const saved: HistorySession[] = [];
      const write = async () => {
        for (let index = 0; index < sessions; index++) saved.push(await writeSyntheticHistory(agentDir, CALLS));
      };
      const read = async () => {
        for (const { file } of saved) {
          const history = await readTaskHistory({ status: "completed", history: { file, startedAt: 0 } });
          if (history.state !== "complete" || history.calls.length !== CALLS || history.reply?.text !== historyReply) {
            throw new Error("Synthetic history was not read in full");
          }
        }
      };
      metrics.historyWrite.push(await measure(historyWrite ? () => historyWrite(context, settings) : write, now));
      if (historyWrite && realWork) await write();
      metrics.historyRead.push(await measure(historyRead ? () => historyRead(context, settings) : read, now));

      const retentionDays = 3;
      if (!historyCleanup) {
        const expiredRecord = jsonl({ pid: process.pid }, { completedAt: Date.now() - 4 * DAY_MS });
        for (const { record } of saved) await writeFile(record, expiredRecord);
      }
      metrics.historyCleanup.push(
        await measure(
          historyCleanup
            ? () => historyCleanup(context, settings)
            : () =>
                cleanupHistory({
                  agentDir,
                  retentionDays,
                  onWarning: () => {
                    throw new Error("Synthetic history cleanup warned");
                  },
                }),
          now,
        ),
      );
      if (!historyCleanup) {
        const names = new Set(await readdir(directory));
        if (names.size !== sessions || !saved.every(({ file }) => names.has(basename(expiryMarker(file))))) {
          throw new Error("Synthetic history cleanup did not expire every session");
        }
      }
      if (realWork) await rm(directory, { recursive: true });
    }
    return { status: "success", metrics };
  } catch {
    return { status: "failed", reason: "execution-error" };
  }
}
