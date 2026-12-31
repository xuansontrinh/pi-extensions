import { getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { expect } from "vitest";
import { requestText } from "./background-conversation.js";

const guidance = {
  "automatic delivery":
    /\bautomat(?:ic|ically)\b[^.!?]{0,90}\b(?:deliver|send|report|receiv|arriv|notif)\w*\b|\b(?:deliver|sent|send|report|receiv|arriv|notif)\w*\b[^.!?]{0,90}\bautomatically\b/i,
  "final results":
    /\b(?:final (?:results?|repl(?:y|ies)|outcomes?|output)|(?:results?|replies|outcomes?) when .{0,55}(?:finish|complet|settle))/i,
  "follow-up turn":
    /\bfollow[- ]?up\b|\b(?:start|trigger|begin|run)\w* (?:\w+ ){0,3}(?:new|another|next) (?:model )?turn\b/i,
  "when Pi is idle": /\b(?:when|once|while|until)\b[^.!?]{0,40}\bidle\b|\bidle (?:Pi|parent session)\b/i,
  "on the originating branch": /\b(?:origin(?:al|ating)?|same|calling) (?:conversation |session )?branch\b/i,
  "in the live session": /\b(?:live|current|same|active|running) (?:Pi |parent )?session\b/i,
  "continue independent work":
    /\b(?:continue|do|work on|proceed with|keep doing) (?:\w+ ){0,3}(?:independent|unrelated) (?:work|tasks?)\b/i,
  "or end the turn": /\bor\b[^.!?]{0,40}\b(?:end|finish|yield|stop)\b[^.!?]{0,30}\bturn\b/i,
  "do not sleep to wait": /\b(?:do not|don’t|don't|never|avoid|no need to|without|no)\b[^.!?]{0,130}\bsleep\w*\b/i,
  "do not poll status to wait":
    /\b(?:do not|don’t|don't|never|avoid|no need to|without|no)\b[^.!?]{0,130}\b(?:poll\w*|repeatedly check(?:ing)? status)\b/i,
  "do not repeatedly check files to wait":
    /\b(?:do not|don’t|don't|never|avoid|no need to|without|no)\b[^.!?]{0,160}\b(?:check|read|watch|poll)\w*\b[^.!?]{0,40}\b(?:files?|reports?)\b/i,
  "wait for final results before dependent work":
    /\b(?:wait|defer|before|until|only after)\w*\b[^.!?]{0,110}\b(?:dependent work|work that depends|rely on|requires? (?:the|those) results?)\b|\b(?:dependent work|work that depends)\b[^.!?]{0,110}\b(?:wait|before|until|only after)\b/i,
};

export function expectBackgroundGuidance(text: string, surface: string) {
  const normalized = text.replace(/\s+/g, " ");
  expect
    .soft(
      Object.entries(guidance)
        .filter(([, pattern]) => !pattern.test(normalized))
        .map(([meaning]) => meaning),
      `missing ${surface} in the outgoing Pi request`,
    )
    .toEqual([]);
}

export function advanceInstructions(request: TranscriptContext, tool: string) {
  const declaration = getCurrentTools(request.messages).find(({ name }) => name === tool);
  expect(declaration, `${tool} in the outgoing Pi tool declarations`).toBeDefined();
  return `${declaration!.description}\n${getCurrentSystemPrompt(request.messages)}`;
}

export function expectAdvanceBackgroundGuidance(request: TranscriptContext, tool: string) {
  const instructions = advanceInstructions(request, tool);
  expectBackgroundGuidance(instructions, `advance ${tool} instructions`);
  const directBackgroundScope =
    /\b(?:for (?:a )?|only )direct (?:background (?:\w+ ){0,2}(?:calls?|commands?)|(?:\w+ ){0,2}(?:calls?|commands?) (?:started )?in the background)\b(?![ ,]+(?:and|or)\b)/i;
  const deliveryPromises = instructions
    .split(/\n|[.!?]\s+/)
    .filter((sentence) => guidance["automatic delivery"].test(sentence));
  expect.soft(deliveryPromises, `${tool} must state an advance delivery promise`).not.toHaveLength(0);
  expect
    .soft(
      deliveryPromises.filter((sentence) => !directBackgroundScope.test(sentence)),
      `${tool} advance delivery promises must be limited to direct background calls`,
    )
    .toEqual([]);
}

export function addedRequestText(before: TranscriptContext, after: TranscriptContext) {
  const priorLines = requestText(before).split("\n");
  return requestText(after)
    .split("\n")
    .filter((line) => {
      const previous = priorLines.indexOf(line);
      if (previous < 0) return true;
      priorLines.splice(previous, 1);
      return false;
    })
    .join("\n");
}

export function expectNoBackgroundReminder(addedText: string) {
  const text = addedText.replace(/\s+/g, " ");
  for (const meaning of [
    "automatic delivery",
    "follow-up turn",
    "do not sleep to wait",
    "do not poll status to wait",
    "do not repeatedly check files to wait",
  ] as const) {
    expect(text, `unexpected ${meaning} in the outgoing Pi request`).not.toMatch(guidance[meaning]);
  }
}

export function providerToolResult(request: TranscriptContext, id: string) {
  const result = request.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
  expect(result, `the outgoing Pi request includes the result for ${id}`).toBeDefined();
  return result!;
}
