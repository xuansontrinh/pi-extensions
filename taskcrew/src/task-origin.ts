import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Session = ExtensionContext["sessionManager"];

export interface TaskOrigin {
  sessionId: string;
  entryId: string;
}

export function taskOrigin(session: Session): TaskOrigin | undefined {
  const entryId = session.getLeafId();
  if (entryId) return { sessionId: session.getSessionId(), entryId };
}

export const onTaskOrigin = ({ sessionId, entryId }: TaskOrigin, session: Session) =>
  sessionId === session.getSessionId() && session.getBranch().some(({ id }) => id === entryId);
