import { createEventParser } from "../../src/events.js";
import { createExecutionState } from "../../src/execution-state.js";
import { renderLive } from "../../src/renderer.js";
import { toolEnd, toolStart } from "../support/activity.js";
import { NOW, taskView } from "../support/inspection.js";
import { jsonl } from "../support/pi-events.js";
import type { ScenarioContext } from "./harness.js";
import { assertSampleCount, measure } from "./measure.js";
import type { ScenarioResult } from "./report.js";

interface Settings {
  samples: number;
}

type Operation = (context: ScenarioContext, settings: Settings) => Promise<void>;

const CALLS = 40;

function collectActivity(chunks: Buffer[]) {
  const parser = createEventParser();
  const state = createExecutionState();
  return chunks.map((chunk, index) => {
    state.apply(parser.write(chunk), NOW + index);
    return taskView({ id: "1", usage: state.usage(), tools: state.tools(), toolCount: state.toolCount() });
  });
}

export async function measureActivity(
  context: ScenarioContext,
  settings: Settings,
  {
    now,
    activityProcessing,
    activityRendering,
  }: { now?: () => number; activityProcessing?: Operation; activityRendering?: Operation } = {},
): Promise<ScenarioResult> {
  const metrics = { activityProcessing: [] as number[], activityRendering: [] as number[] };
  try {
    assertSampleCount(settings.samples);
    let chunks: Buffer[] = [];
    if (!activityProcessing || !activityRendering) {
      chunks = Array.from({ length: CALLS }, (_, index) => {
        const id = `call-${index + 1}`;
        return [
          Buffer.from(jsonl(toolStart(id, "read", { path: `example-${index + 1}.txt` }))),
          Buffer.from(jsonl(toolEnd(id, "read", "Synthetic result"))),
        ];
      }).flat();
    }
    const frames = activityRendering ? [] : collectActivity(chunks);
    for (let sample = 0; sample < settings.samples; sample++) {
      metrics.activityProcessing.push(
        await measure(() => {
          if (activityProcessing) return activityProcessing(context, settings);
          const last = collectActivity(chunks).at(-1);
          if (last?.toolCount !== CALLS || last.tools.at(-1)?.state !== "done") {
            throw new Error("Synthetic activity did not process every call");
          }
        }, now),
      );
      metrics.activityRendering.push(
        await measure(() => {
          if (activityRendering) return activityRendering(context, settings);
          for (const [index, frame] of frames.entries()) {
            renderLive([frame], { now: NOW + index, width: 100, rows: 12, mode: "full" });
          }
        }, now),
      );
    }
    return { status: "success", metrics };
  } catch {
    return { status: "failed", reason: "execution-error" };
  }
}
