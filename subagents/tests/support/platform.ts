import { onTestFinished } from "vitest";

/** Makes the code under test see another platform until the test finishes. */
export function onPlatform(value: NodeJS.Platform): void {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value });
  onTestFinished(() => void Object.defineProperty(process, "platform", platform));
}
