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
import { captureAnchor } from '../src/services/knowledge-capture-anchor.js';
import { recordSessionTurnInput, stageSessionTurnInbound } from '../src/services/session-turns.js';
import * as sessions from '../src/services/session-store.js';
import { CaptureQueue } from '../src/services/knowledge-capture-queue.js';
import { defaultCapture } from '../src/services/knowledge-capture-config.js';
import * as model from '../src/services/codex-app-threads.js';
import { getSkillFeedbackStore, __testOnly_closeSkillFeedbackStores } from '../src/services/skill-feedback-store.js';

const original = config.session.dataDir;
let dir: string;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await __testOnly_closeSkillFeedbackStores();
  config.session.dataDir = original;
  rmSync(dir, { force: true, recursive: true });
});

function topicCapture(scope: 'chat' | 'thread' = 'thread', mode: 'chat' | 'shared' | 'new-topic' | 'chat-topic' = 'chat-topic', dm = false) {
  config.session.dataDir = dir = mkdtempSync(join(tmpdir(), 'capture-topic-'));
  const app = 'cli_capture_topic';
  const chatId = 'oc_chat';
  const settings = { ...defaultCapture, enabled: true };
  const bot = registerBot({ larkAppId: app, larkAppSecret: 'test', cliId: 'codex-app', workingDir: dir,
    allowedUsers: ['ou_manager'], knowledgeCapture: settings, chatReplyModes: { [chatId]: mode } } as BotConfig);
  const anchor = captureAnchor(app, { scope, chatId, chatType: dm ? 'p2p' : 'group', createdAt: new Date(10).toISOString() }, 'om_question');
  const job = { app, settings, chat: chatId, actor: 'ou_manager', session: 'session', turn: 'turn',
    message: 'om_reply', ...anchor, end: 30, id: 'capture', at: 31, target: 'notes.md' };
  const message = (id: string, thread = 'omt_current', at = 20) => ({
    message_id: id, chat_id: job.chat, thread_id: thread || undefined, create_time: String(at), msg_type: 'text',
    body: { content: JSON.stringify({ text: id }) },
  });
  const detail = vi.spyOn(transport, 'getMessageDetail').mockResolvedValue({ items: [message(job.message)] });
  const thread = vi.spyOn(transport, 'listMessagesByThreadId').mockResolvedValue([]);
  const chat = vi.spyOn(transport, 'listSessionMessagesPage').mockResolvedValue({ messages: [], hasMore: false });
  const generate = vi.spyOn(model, 'generateIsolatedCodexText').mockResolvedValue('{"title":"标题","body":"正文"}');
  return { job, bot, message, detail, thread, chat, generate };
}

it.each(['related', 'session'] as const)('keeps a thread session isolated without a root in %s scope', async scope => {
  const { job, thread, chat, detail, generate, message } = topicCapture('thread', 'new-topic');
  job.settings.scope = scope;
  thread.mockResolvedValue([message('om_history'), message('om_other', 'omt_other'), message(job.input), message('om_later', 'omt_current', 31)]);
  await summarizeCapture(job);
  expect(thread).toHaveBeenCalledWith(job.app, 'omt_current', 0);
  expect(chat).not.toHaveBeenCalled();
  expect(detail).toHaveBeenCalledTimes(1);
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({
    question: [{ id: job.input }], answer: job.message, history: [{ id: 'om_history' }],
  });
});

it.each(['chat', 'shared'] as const)('merges and orders shared history for %s even after the mode changes', async mode => {
  const { job, bot, message, chat, detail, thread, generate } = topicCapture('chat', mode);
  bot.config.chatReplyModes = { [job.chat]: 'chat-topic' };
  job.settings.scope = mode === 'shared' ? 'session' : 'related';
  detail.mockResolvedValue({ items: [{ ...message(job.message, mode === 'shared' ? 'omt_current' : '', 21), update_time: '25' }] });
  const root = message('om_root', 'omt_other', 15);
  chat.mockResolvedValueOnce({ messages: [message('om_main', '', 24), message('om_after', 'omt_future', 26)], hasMore: true, pageToken: 'next' })
    .mockResolvedValueOnce({ messages: [message('om_old', '', 2), root, message('om_current', 'omt_current', 18)], hasMore: false });
  thread.mockImplementation(async (_, id) => id === 'omt_other'
    ? [root, message('om_evidence', id, 22), message('om_later', id, 26)]
    : [message(job.input), message('om_foreign', 'omt_foreign')]);
  await summarizeCapture(job);
  expect(chat).toHaveBeenCalledTimes(2);
  expect(thread).toHaveBeenCalledTimes(2);
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({
    question: [{ id: job.input }], history: [{ id: 'om_root' }, { id: 'om_current' },
      { id: 'om_evidence', threadId: 'omt_other' }, { id: 'om_main' }],
  });
});

it('keeps an unchanged question converted to a topic after delivery, excluding later edits and replies', async () => {
  const { job, detail, chat, thread, generate, message } = topicCapture('chat', 'chat');
  const at = Date.now();
  stageSessionTurnInbound(dir, job.session, job.turn, { via: 'lark', messageId: job.input, text: '原提问',
    placement: { kind: 'chat' } });
  recordSessionTurnInput({ dataDir: dir, sessionId: job.session, turnId: job.turn, input: '原提问', cliId: 'codex', at });
  const request = { ...job, start: at - 1, end: at + 5 };
  detail.mockResolvedValue({ items: [message(job.message, '', at + 5)] });
  const root = { ...message(job.input, 'omt_new', at), update_time: String(at + 10), updated: true,
    body: { content: JSON.stringify({ text: '原提问' }) } };
  chat.mockResolvedValue({ messages: [root], hasMore: false });
  thread.mockResolvedValue([root, message('om_later', 'omt_new', at + 10)]);
  await summarizeCapture(request);
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({ question: [{ text: '原提问' }], history: [] });
  root.body.content = JSON.stringify({ text: '事后编辑' });
  await expect(summarizeCapture(request)).rejects.toThrow('未能读取');
  expect(generate).toHaveBeenCalledTimes(1);
});

it('keeps ordinary quotes but not independent topics in a chat-topic main session', async () => {
  const { job, bot, detail, chat, thread, generate, message } = topicCapture('chat');
  bot.config.chatReplyModes = { [job.chat]: 'shared' };
  const quote = (id: string) => ({ ...message(id, ''), root_id: 'om_original' });
  detail.mockResolvedValue({ items: [quote(job.message)] });
  chat.mockResolvedValue({ messages: [quote(job.input), quote('om_previous'), message('om_topic')], hasMore: false });
  await summarizeCapture(job);
  expect(thread).not.toHaveBeenCalled();
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({
    question: [{ id: job.input }], history: [{ id: 'om_previous' }],
  });
});

it('uses recorded Lark placements to include new replies under an older root on a legacy card', async () => {
  const { job, detail, chat, thread, generate, message } = topicCapture('chat');
  const at = Date.now();
  const sessionId = job.session;
  const turnId = 'om_earlier';
  stageSessionTurnInbound(dir, sessionId, turnId, { via: 'lark', messageId: turnId, text: 'old',
    placement: { kind: 'thread', rootMessageId: 'om_older_root' } });
  recordSessionTurnInput({ dataDir: dir, sessionId, turnId, input: 'old', cliId: 'codex', at });
  const resolve = vi.spyOn(transport, 'getMessageThreadId').mockResolvedValue('omt_old');
  detail.mockResolvedValue({ items: [message(job.message, '', at + 4)] });
  chat.mockResolvedValue({ messages: [message(job.input, '', at + 2), message('om_outside', 'omt_outside', at + 1)], hasMore: false });
  thread.mockResolvedValue([message('om_before', 'omt_old', at - 2), message('om_new', 'omt_old', at + 1)]);
  await summarizeCapture({ ...job, sharedTopics: undefined, start: at - 1, end: at + 5 });
  expect(resolve).toHaveBeenCalledWith(job.app, 'om_older_root');
  expect(thread).toHaveBeenCalledTimes(1);
  expect(JSON.parse(generate.mock.calls[0][1]).history).toEqual([expect.objectContaining({ id: 'om_new' })]);
});

it('stops at the split when a shared topic becomes a separate BotMux session', async () => {
  const { job, detail, message, chat, thread, generate } = topicCapture('chat', 'shared');
  const time = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(time);
  sessions.init(job.app);
  const main = sessions.createSession(job.chat, 'om_start', 'main', 'group', 'chat');
  main.replyThreadAliases = { om_root: { createdAt: main.createdAt, lastUsedAt: main.createdAt } };
  sessions.updateSession(main);
  vi.setSystemTime(time + 10);
  sessions.createSession(job.chat, 'om_root', 'split', 'group', 'thread');
  sessions.createSession(job.chat, 'om_fork', 'fork', 'group', 'thread');
  detail.mockResolvedValue({ items: [message(job.message, '', time + 20)] });
  chat.mockResolvedValue({ messages: [message('om_root', 'omt_shared', time + 1), message('om_fork', 'omt_fork', time + 8),
    message(job.input, '', time + 15)], hasMore: false });
  thread.mockResolvedValue([message('om_before', 'omt_shared', time + 3), message('om_after', 'omt_shared', time + 11)]);
  await summarizeCapture({ ...job, session: main.sessionId, start: time, end: time + 20 });
  expect(thread).toHaveBeenCalledTimes(1);
  expect(JSON.parse(generate.mock.calls[0][1]).history).toMatchObject([{ id: 'om_root' }, { id: 'om_before' }]);
});

it('keeps the current exchange narrow even if a shared reply is displayed in a different place', async () => {
  const { job, detail, message, thread, chat, generate } = topicCapture('chat', 'shared');
  job.settings.scope = 'turn';
  detail.mockResolvedValueOnce({ items: [message(job.message)] }).mockResolvedValueOnce({ items: [message(job.input, '')] });
  await summarizeCapture(job);
  expect(thread).not.toHaveBeenCalled();
  expect(chat).not.toHaveBeenCalled();
  expect(JSON.parse(generate.mock.calls[0][1])).toMatchObject({ question: [{ id: job.input }], history: [] });
});

it('does not expand group topics for a private chat', async () => {
  const { job, detail, message, chat, thread, generate } = topicCapture('chat', 'shared', true);
  detail.mockResolvedValue({ items: [message(job.message, '')] });
  chat.mockResolvedValue({ messages: [message('om_previous', ''), message(job.input, ''), message('om_other')], hasMore: false });
  await summarizeCapture(job);
  expect(thread).not.toHaveBeenCalled();
  expect(JSON.parse(generate.mock.calls[0][1]).history).toMatchObject([{ id: 'om_previous' }]);
});

it('preserves a thread session in a shared group when topic history fails', async () => {
  const { job, thread, chat, generate } = topicCapture('thread', 'shared');
  thread.mockRejectedValue(new Error('thread unavailable'));
  await expect(summarizeCapture(job)).rejects.toThrow('thread unavailable');
  expect(chat).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it('stops when a thread session cannot identify its native topic', async () => {
  const { job, detail, message, chat, thread, generate } = topicCapture();
  detail.mockResolvedValue({ items: [message(job.message, '')] });
  await expect(summarizeCapture(job)).rejects.toThrow('所属话题');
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
