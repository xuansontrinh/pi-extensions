import { fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  SessionManager,
  type ContextEvent,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import subagentExtension from "../../index.js";
import type { Home } from "./delegation.js";
import { scout } from "./display.js";
import { createOfflineSession } from "./offline-pi.js";

type Messages = ContextEvent["messages"];

export const completionControls = ["\x1b[2J\x1b[3J", "\x1b]0;completion-title\x07", "\x9b5;5H"];
export const outputControls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

export const backgroundScout = (task: string) => fauxToolCall("subagent", { ...scout(task), background: true });

export const messageText = (content: string | readonly { type: string; text?: string }[]) =>
  typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

export const requestText = ({ messages }: TranscriptContext) =>
  messages.map(({ content }) => messageText(content)).join("\n");

export function observeConversation() {
  const requests: Messages[] = [];
  const notify = vi.fn();
  const extension: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      vi.spyOn(ctx.ui, "notify").mockImplementation(notify);
    });
    pi.on("context", ({ messages }) => void requests.push([...messages]));
  };
  return { requests, notify, extension };
}

export function completionMessages(messages: readonly Messages[number][], marker: string) {
  return messages
    .filter((message) => message.role === "custom")
    .filter(({ content }) => messageText(content).includes(marker));
}

export function waitForCompletion({ requests }: ReturnType<typeof observeConversation>, marker: string) {
  return vi.waitFor(
    () => {
      const request = requests.find((messages) => completionMessages(messages, marker).length > 0);
      expect(request, `an automatic model request containing the completion for ${marker}`).toBeDefined();
      return request!;
    },
    { timeout: 3_000 },
  );
}

export async function crewConversation(
  home: Home,
  manager = SessionManager.inMemory(home.cwd),
  extensions: ExtensionFactory[] = [],
) {
  vi.stubEnv("PI_OFFLINE", "1");
  const model = fauxProvider();
  const observed = observeConversation();
  const runtime = await createAgentSessionRuntime(
    (options) =>
      createOfflineSession(model, { ...options, extensions: [subagentExtension, ...extensions, observed.extension] }),
    { ...home, sessionManager: manager },
  );
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= runtime.dispose());
  onTestFinished(close);
  const bind = (session: typeof runtime.session) => session.bindExtensions({ mode: "rpc" });
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  return { runtime, model, observed, close };
}
