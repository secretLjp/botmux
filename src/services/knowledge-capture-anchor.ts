import { resolveRegularGroupMode } from './chat-reply-mode-store.js';
import type { Session } from '../types.js';

// Resolve the per-chat override at delivery. A later /reply-mode change must
// not change which topics an old card can include.
export function captureAnchor(app: string, session: Pick<Session, 'createdAt' | 'scope' | 'chatType' | 'chatId'>, input: string) {
  const dm = session.chatType === 'p2p';
  const thread = session.scope !== 'chat';
  const mode = !dm && !thread ? resolveRegularGroupMode(app, session.chatId) : undefined;
  return { start: Date.parse(session.createdAt), input, dm, thread, sharedTopics: mode === 'chat' || mode === 'shared' };
}
