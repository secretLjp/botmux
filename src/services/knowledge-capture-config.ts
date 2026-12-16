export interface KnowledgeCapture {
  enabled: boolean;
  chats: 'all' | 'group' | 'p2p';
  scope: 'turn' | 'related' | 'session';
  name: string;
  prompt: string;
  destination: 'markdown' | 'docx';
  target: string;
}

export const defaultCapture: KnowledgeCapture = {
  enabled: false, chats: 'group', scope: 'related', name: '经验总结',
  prompt: '提炼背景、关键步骤、结果和可复用的经验，保留适用条件，省略无关讨论和空章节。',
  destination: 'markdown', target: 'knowledge/collections/experiences.md',
};

export function parseCapture(value: unknown): KnowledgeCapture | undefined {
  if (!value || typeof value !== 'object') return;
  const { enabled, chats, scope, name, prompt, destination, target } = value as KnowledgeCapture;
  if (typeof enabled !== 'boolean' || !['all', 'group', 'p2p'].includes(chats)
    || !['turn', 'related', 'session'].includes(scope) || !['markdown', 'docx'].includes(destination)
    || typeof name !== 'string' || !name.trim() || name.length > 80
    || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000
    || typeof target !== 'string' || !target.trim() || target.length > 1024) return;
  const path = target.trim();
  if (destination === 'markdown') {
    if (!/\.md$/i.test(path) || /[\\:\x00-\x1f]/.test(path)
      || path.split('/').some(part => !part || part.startsWith('.'))
      || /^(?:repos\/readonly|knowledge\/docs-cache)\//.test(path)) return;
  } else if (!/^https:\/\/(?:[\w-]+\.)*(?:feishu\.cn|larkoffice\.com|larksuite\.com)\/(?:wiki|docx)\/[a-zA-Z0-9]+\/?(?:[?#][^\s]*)?$/.test(path)) return;
  return { enabled, chats, scope, name: name.trim(), prompt: prompt.trim(), destination,
    target: destination === 'markdown' ? path : path.split(/[?#]/)[0].replace(/\/$/, '') };
}

export function captureEnabled(cfg: KnowledgeCapture | undefined, isPrivate: boolean): cfg is KnowledgeCapture {
  return !!cfg?.enabled && (cfg.chats === 'all' || cfg.chats === (isPrivate ? 'p2p' : 'group'));
}
