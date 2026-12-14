import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerBot, type BotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { attachCaptureButton } from '../src/im/lark/knowledge-capture-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import * as transport from '../src/im/lark/client.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { recoverCaptures } from '../src/services/knowledge-capture.js';
import { CaptureQueue } from '../src/services/knowledge-capture-queue.js';
import { defaultCapture } from '../src/services/knowledge-capture-config.js';
import * as model from '../src/services/codex-app-threads.js';
import { getSkillFeedbackStore, __testOnly_closeSkillFeedbackStores } from '../src/services/skill-feedback-store.js';

const original = config.session.dataDir;
let dir: string;

afterEach(async () => {
  vi.restoreAllMocks();
  await __testOnly_closeSkillFeedbackStores();
  config.session.dataDir = original;
  rmSync(dir, { force: true, recursive: true });
});

it('does not replay a full-session draft after a bot switched to current exchange only', async () => {
  config.session.dataDir = dir = mkdtempSync(join(tmpdir(), 'capture-scope-'));
  const app = 'cli_capture_scope';
  const settings = { ...defaultCapture, enabled: true, scope: 'session' as const, target: 'notes.md' };
  const target = join(dir, settings.target);
  registerBot({ larkAppId: app, larkAppSecret: 'test', cliId: 'codex-app', allowedUsers: ['ou_manager'],
    workingDir: dir, knowledgeCapture: { ...settings, scope: 'turn' } } as BotConfig);
  const q = new CaptureQueue(dir, app, { allowed: () => false, summarize: vi.fn(), append: vi.fn(), notify: vi.fn() });
  await q.close();
  const db = openDatabaseSyncOrThrow(join(dir, 'knowledge-capture.sqlite'));
  const previous = { app, chat: 'oc_chat', id: 'old', actor: 'ou_manager', settings, target, at: 123,
    draft: { title: 'session', body: 'prior conversation' } };
  db.prepare("INSERT INTO captures VALUES (?, ?, 'running', ?)").run(previous.id, app, JSON.stringify(previous));
  const notice = vi.spyOn(transport, 'sendEphemeralCard').mockResolvedValue('om_notice');
  recoverCaptures(app);
  await vi.waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
  expect(db.prepare("SELECT state FROM captures WHERE id='old'").get()).toMatchObject({ state: 'failed' });
  expect(existsSync(target)).toBe(false);
  db.close();
});

it('saves a real final card from a co-owner click, including after the session has closed', async () => {
  config.session.dataDir = dir = mkdtempSync(join(tmpdir(), 'capture-flow-'));
  const app = 'cli_capture_flow';
  const chat = 'oc_chat';
  const bot = registerBot({ larkAppId: app, larkAppSecret: 'test', cliId: 'codex-app',
    allowedUsers: ['ou_owner', 'ou_manager'], workingDir: dir,
    knowledgeCapture: { ...defaultCapture, enabled: true, target: 'notes.md' } } as BotConfig);
  bot.resolvedAllowedUsers = ['ou_owner', 'ou_manager'];
  const store = await getSkillFeedbackStore(dir);
  const raw = attachCaptureButton(buildCanonicalFinalReplyCard({ markdown: '编译耗时没有变化，增加的是队列等待。' }));
  const button = JSON.parse(raw).body.elements.at(-1).columns.at(-1).elements[0];
  const event = { context: { open_chat_id: chat, open_message_id: 'om_reply' },
    operator: { open_id: 'ou_guest' }, action: { tag: 'button', value: button.behaviors[0].value } };
  const click = () => handleCardAction(event, { activeSessions: new Map() } as any, app);
  await store.recordTurnDelivery({
    botAppId: app, sessionId: 'session', turnId: 'om_question', platform: 'lark', platformAppId: app,
    platformMessageId: 'om_reply', chatId: chat, content: 'result', cliId: 'codex-app', cardMode: 'card', status: 'delivered',
    context: { capture: { start: 12, input: 'om_question', dm: false, thread: false } },
  });
  const answer = { message_id: 'om_reply', chat_id: chat, create_time: '21', msg_type: 'interactive', body: { content: raw } };
  const question = { message_id: 'om_question', chat_id: chat, create_time: '13', msg_type: 'text', body: { content: '{"text":"为什么构建变慢？"}' } };
  const detail = vi.spyOn(transport, 'getMessageDetail').mockResolvedValue({ items: [answer] });
  vi.spyOn(transport, 'listSessionMessagesPage').mockResolvedValue({ messages: [question, answer], hasMore: false });
  const notice = vi.spyOn(transport, 'sendEphemeralCard').mockResolvedValue('om_notice');
  const generate = vi.spyOn(model, 'generateIsolatedCodexText').mockResolvedValue(JSON.stringify({ title: '构建排队', body: '检查任务时间线' }));
  expect((await click()).toast.type).toBe('warning');
  expect(detail).not.toHaveBeenCalled();
  event.operator.open_id = 'ou_manager';
  event.context.open_chat_id = 'oc_foreign';
  expect((await click()).toast.type).toBe('error');
  event.context.open_chat_id = chat;
  expect((await click()).toast.type).toBe('success');
  await vi.waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
  expect(notice).toHaveBeenCalledWith(app, chat, 'ou_manager', expect.not.stringContaining('knowledge_retry'));
  expect(generate).toHaveBeenCalledTimes(1);
  const prompt = JSON.parse(generate.mock.calls[0][1]);
  expect(prompt.answer).toContain('队列等待');
  expect(prompt.question[0].text).toContain('构建变慢');
  expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toContain('检查任务时间线');
  expect((await click()).toast.type).toBe('info');
  expect(generate).toHaveBeenCalledTimes(1);
});
