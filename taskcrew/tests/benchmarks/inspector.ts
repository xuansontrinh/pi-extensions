import { EventEmitter, once } from "node:events";
import { createInspector } from "../../src/inspector.js";
import { LARGE, memoryTerminal } from "../support/display.js";
import { KEYS, NOW, plainTheme, taskView } from "../support/inspection.js";
import type { ScenarioContext } from "./harness.js";
import { useHistoryProfile, writeSyntheticHistory } from "./history-fixture.js";
import { assertSampleCount, measure } from "./measure.js";
import type { ScenarioResult } from "./report.js";

interface Settings {
  samples: number;
}

type Operation = (context: ScenarioContext, settings: Settings) => Promise<void>;

export async function measureInspector(
  context: ScenarioContext,
  settings: Settings,
  {
    now,
    inspectorOpen,
    inspectorNavigation,
    inspectorRefresh,
  }: {
    now?: () => number;
    inspectorOpen?: Operation;
    inspectorNavigation?: Operation;
    inspectorRefresh?: Operation;
  } = {},
): Promise<ScenarioResult> {
  const metrics = {
    inspectorOpen: [] as number[],
    inspectorNavigation: [] as number[],
    inspectorRefresh: [] as number[],
  };
  try {
    assertSampleCount(settings.samples);
    if (!inspectorRefresh) useHistoryProfile(context);
    const calls = 8;
    // The file can lead the live view; advancing the observed count then forces a reread without fixture writes.
    const saved = inspectorRefresh ? undefined : await writeSyntheticHistory(context.agentDir, calls + 1);
    const views = [
      taskView({ id: "1", title: "First synthetic task" }),
      taskView({
        id: "2",
        title: "Second synthetic task",
        ...(saved && { history: { file: saved.file, startedAt: NOW }, toolCount: calls }),
      }),
      taskView({ id: "3", title: "Third synthetic task" }),
    ];

    for (let sample = 0; sample < settings.samples; sample++) {
      const display = memoryTerminal(LARGE);
      const events = new EventEmitter();
      let inspector: ReturnType<typeof createInspector>;
      function draw() {
        display.terminal.write(`\x1b[2J\x1b[H${inspector.render(LARGE.columns).join("\r\n")}`);
      }
      function open() {
        inspector = createInspector({
          now: () => NOW,
          theme: plainTheme,
          height: LARGE.rows,
          currentRun: () => ["1", "2", "3"],
          onClose: () => undefined,
          onChange: () => events.emit("refreshed"),
        });
        views.forEach((view) => inspector.update(view));
        inspector.openList();
        draw();
      }
      function navigate() {
        for (const key of [KEYS.down, "\r"]) {
          inspector.handleInput(key);
          draw();
        }
      }
      async function redrawHistory(action: () => void) {
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(5_000)]);
        await Promise.all([
          once(events, "refreshed", { signal }),
          Promise.resolve().then(() => {
            action();
            draw();
          }),
        ]);
        draw();
      }

      metrics.inspectorOpen.push(await measure(inspectorOpen ? () => inspectorOpen(context, settings) : open, now));
      if (!inspectorOpen && !display.screen().includes("Third synthetic task")) {
        throw new Error("Synthetic inspector did not open the task list");
      }
      if (inspectorOpen && (!inspectorNavigation || !inspectorRefresh)) open();
      metrics.inspectorNavigation.push(
        await measure(inspectorNavigation ? () => inspectorNavigation(context, settings) : navigate, now),
      );
      if (!inspectorNavigation && !display.screen().includes("Task 2 of 3")) {
        throw new Error("Synthetic inspector did not navigate to the target task");
      }
      if (!inspectorRefresh) {
        if (inspectorNavigation) navigate();
        await redrawHistory(() => inspector.handleInput("h"));
        if (!display.screen().includes(`${calls} of ${calls}`)) {
          throw new Error("Synthetic inspector did not load the initial history");
        }
      }
      metrics.inspectorRefresh.push(
        await measure(
          inspectorRefresh
            ? () => inspectorRefresh(context, settings)
            : () => redrawHistory(() => inspector.update({ ...views[1]!, toolCount: calls + 1 })),
          now,
        ),
      );
      if (!inspectorRefresh && !display.screen().includes(`${calls + 1} of ${calls + 1}`)) {
        throw new Error("Synthetic inspector did not refresh the saved activity");
      }
    }
    return { status: "success", metrics };
  } catch {
    return { status: "failed", reason: "execution-error" };
  }
}
