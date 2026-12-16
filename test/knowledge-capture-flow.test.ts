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
import { summarizeCapture } from '../src/services/knowledge-capture-context.js';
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

function topicCapture() {
  config.session.dataDir = dir = mkdtempSync(join(tmpdir(), 'capture-topic-'));
  const app = 'cli_capture_topic';
  const settings = { ...defaultCapture, enabled: true };
  registerBot({ larkAppId: app, larkAppSecret: 'test', cliId: 'codex-app', workingDir: dir,
    allowedUsers: ['ou_manager'], knowledgeCapture: settings } as BotConfig);
  const job = { app, settings, chat: 'oc_chat', actor: 'ou_manager', dm: false, session: 'session', turn: 'turn',
    message: 'om_reply', input: 'om_question', start: 10, end: 30, id: 'capture', at: 31, target: 'notes.md' };
  const message = (id: string, thread = 'omt_current') => ({
    message_id: id, chat_id: job.chat, thread_id: thread, create_time: '20', msg_type: 'text',
    body: { content: JSON.stringify({ text: id }) },
  });
  const detail = vi.spyOn(transport, 'getMessageDetail').mockResolvedValue({ items: [message(job.message)] });
  const mode = vi.spyOn(transport, 'getChatModeStrict').mockResolvedValue('topic');
  const thread = vi.spyOn(transport, 'listMessagesByThreadId').mockResolvedValue([]);
  const chat = vi.spyOn(transport, 'listSessionMessagesPage').mockResolvedValue({ messages: [], hasMore: false });
  const generate = vi.spyOn(model, 'generateIsolatedCodexText').mockResolvedValue('{"title":"标题","body":"正文"}');
  return { job, message, detail, mode, thread, chat, generate };
}

it.each(['related', 'session'] as const)('reads only the selected topic without a root in %s scope', async scope => {
  const { job, thread, chat, detail, generate, message } = topicCapture();
  job.settings.scope = scope;
  thread.mockResolvedValue([message('om_history'), message('om_other', 'omt_other'), message(job.input),
    { ...message('om_later'), create_time: '31' }]);
  await summarizeCapture(job);
  expect(thread).toHaveBeenCalledWith(job.app, 'omt_current', 0);
  expect(chat).not.toHaveBeenCalled();
  expect(detail).toHaveBeenCalledTimes(1);
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({
    question: [{ id: job.input }], answer: job.message, history: [{ id: 'om_history' }],
  });
});

it('uses the native topic even when a regular group shares one BotMux session', async () => {
  const { job, mode, thread, chat, generate, message } = topicCapture();
  mode.mockResolvedValue('group');
  thread.mockResolvedValue([message(job.input), message('om_followup'), message('om_other', 'omt_other')]);
  await summarizeCapture({ ...job, thread: false });
  expect(thread).toHaveBeenCalledWith(job.app, 'omt_current', 0);
  expect(chat).not.toHaveBeenCalled();
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({
    question: [{ id: job.input }], history: [{ id: 'om_followup' }],
  });
});

it('keeps quoted messages in the regular group chat and excludes native topic roots', async () => {
  const { job, mode, detail, chat, thread, generate, message } = topicCapture();
  mode.mockResolvedValue('group');
  const quote = (id: string) => ({ ...message(id), thread_id: undefined, root_id: 'om_original' });
  detail.mockResolvedValue({ items: [quote(job.message)] });
  chat.mockResolvedValue({ messages: [quote(job.input), quote('om_previous'), message('om_topic')], hasMore: false });
  await summarizeCapture({ ...job, thread: false });
  expect(thread).not.toHaveBeenCalled();
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({
    question: [{ id: job.input }], history: [{ id: 'om_previous' }],
  });
});

it('does not restore a topic question into a flat group answer by direct lookup', async () => {
  const { job, mode, detail, message, generate } = topicCapture();
  mode.mockResolvedValue('group');
  job.settings.scope = 'turn';
  detail.mockResolvedValueOnce({ items: [{ ...message(job.message), thread_id: undefined }] })
    .mockResolvedValue({ items: [message(job.input)] });
  await expect(summarizeCapture(job)).rejects.toThrow('对应的提问');
  expect(generate).not.toHaveBeenCalled();
});

it('preserves the original thread scope after the chat switches to group mode', async () => {
  const { job, thread, chat, mode, generate } = topicCapture();
  mode.mockResolvedValue('group');
  thread.mockRejectedValue(new Error('thread unavailable'));
  await expect(summarizeCapture({ ...job, thread: true })).rejects.toThrow('thread unavailable');
  expect(chat).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it.each(['unknown', 'topic'] as const)('stops before reading history with unresolved %s scope', async type => {
  const { job, detail, message, mode, chat, thread, generate } = topicCapture();
  mode.mockResolvedValue(type);
  detail.mockResolvedValue({ items: [message(job.message, '')] });
  await expect(summarizeCapture(job)).rejects.toThrow(type === 'unknown' ? '群类型' : '所属话题');
  expect(chat).not.toHaveBeenCalled();
  expect(thread).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it.each(['turn', 'related'] as const)('rejects a question from another topic in %s scope', async scope => {
  const { job, detail, message, chat, generate } = topicCapture();
  job.settings.scope = scope;
  detail.mockResolvedValueOnce({ items: [message(job.message)] })
    .mockResolvedValue({ items: [message(job.input, 'omt_other')] });
  await expect(summarizeCapture(job)).rejects.toThrow('对应的提问');
  expect(detail).toHaveBeenCalledTimes(scope === 'turn' ? 2 : 1);
  expect(chat).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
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
  vi.spyOn(transport, 'getChatModeStrict').mockResolvedValue('group');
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
