import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachCaptureButton, captureResultCard } from '../src/im/lark/knowledge-capture-card.js';
import { buildReplyCardActionOverflow, buildReplyCardChromeRow } from '../src/im/lark/reply-card-actions.js';
import { defaultCapture, captureEnabled, parseCapture } from '../src/services/knowledge-capture-config.js';
import { captureMaterial } from '../src/services/knowledge-capture-context.js';
import { CaptureQueue, type CaptureJob, type CaptureRequest, type CaptureSteps } from '../src/services/knowledge-capture-queue.js';
import { appendMarkdown, appendDocument, markdownPath } from '../src/services/knowledge-capture-storage.js';
import { notifyCapture } from '../src/services/knowledge-capture.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

let dir: string;
let input: CaptureRequest;
const draft = { title: '排队', body: '### 耗时\n- 对比编译时间' };
const job = (): CaptureJob => ({ ...input, id: 'c'.repeat(64), at: 1000, draft });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'knowledge-capture-'));
  input = { app: 'cli_a', chat: 'oc_a', actor: 'ou_a', dm: false, session: 'session', turn: 'turn', message: 'om_reply',
    input: 'om_question', start: 10, end: 80, settings: { ...defaultCapture, enabled: true }, target: join(dir, 'a.md') };
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('capture control', () => {
  it.each([true, false])('does not require or replace the overflow menu (%s)', menu => {
    const footer = { element: { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'time' } };
    const controls = menu ? [buildReplyCardActionOverflow({ larkAppId: input.app, sessionId: input.session, rootId: 'om_root', chatId: input.chat })] : [];
    const original = { body: { elements: [buildReplyCardChromeRow({ footer, controls })] } };
    const card = JSON.parse(attachCaptureButton(JSON.stringify(original)));
    const row = card.body.elements[0].columns.flatMap((c: any) => c.elements);
    expect(row[0]).toEqual(footer.element);
    expect(row[1].behaviors[0].value).toEqual({ action: 'knowledge_capture' });
    expect(row.slice(2)).toEqual(controls);
  });

  it('limits the control to configured chats and targets', () => {
    expect(captureEnabled(defaultCapture, true)).toBe(false);
    expect(captureEnabled(defaultCapture, false)).toBe(false);
    const config = input.settings;
    expect(captureEnabled(config, true)).toBe(false);
    expect(captureEnabled(config, false)).toBe(true);
    for (const target of ['../other.md', '/tmp/private.md', 'knowledge/docs-cache/file.md', 'x.json']) {
      expect(parseCapture({ ...config, target })).toBeUndefined();
    }
    expect(parseCapture({ ...config, destination: 'docx', target: 'https://test.feishu.cn/wiki/Doc123?x=y' })?.target)
      .toBe('https://test.feishu.cn/wiki/Doc123');
    expect(parseCapture({ ...config, destination: 'docx', target: 'https://feishu.cn.invalid/wiki/Doc123' })).toBeUndefined();
    symlinkSync(tmpdir(), join(dir, 'other'));
    expect(() => markdownPath(dir, 'other/f.md')).toThrow();
  });

  it('sends results only to the operator, including retry and DM fallback', async () => {
    const direct = vi.fn(async () => 'dm');
    const ephemeral = vi.fn(async () => 'ep');
    await notifyCapture(job(), ephemeral, direct);
    expect(ephemeral).toHaveBeenCalledWith(input.app, input.chat, input.actor, expect.any(String));
    expect(direct).not.toHaveBeenCalled();
    ephemeral.mockRejectedValueOnce(new Error());
    await notifyCapture({ ...job(), error: 'error' }, ephemeral, direct);
    expect(direct).toHaveBeenCalledWith(input.app, input.actor, expect.stringContaining('knowledge_retry'), 'interactive');
    await notifyCapture({ ...job(), dm: true }, ephemeral, direct);
    expect(ephemeral).toHaveBeenCalledTimes(2);
    expect(direct).toHaveBeenCalledTimes(2);
  });

  it('previews saved text without rendering markup and keeps both destinations actionable', () => {
    const j = { ...job(), settings: { ...input.settings, destination: 'docx' as const },
      receipt: 'https://test.feishu.cn/docx/Doc#heading',
      draft: { title: '延迟', body: '### 结论\n- **排队**增加 [20 分钟](https://example.com)\n' + '长'.repeat(250) } };
    const card = JSON.parse(captureResultCard(j, 'source'));
    expect(card.header.title.content).toContain(j.draft.title);
    const [preview, actions] = card.body.elements;
    expect(preview.text.tag).toBe('plain_text');
    expect(preview.text.content).toMatch(/^排队增加 20 分钟\n长+…$/);
    expect(actions.columns.map((column: any) => column.elements[0].behaviors[0].default_url)).toEqual([j.receipt, 'source']);
    const local = JSON.parse(captureResultCard({ ...job(), receipt: input.target }, 'source'));
    expect(local.header.subtitle.content).toContain(input.settings.target);
    expect(local.body.elements[1].columns).toHaveLength(1);
  });

  it('renders retry without a draft when summarization failed', () => {
    const j = { ...job(), draft: undefined, error: 'unavailable' };
    const [reason, actions] = JSON.parse(captureResultCard(j, 'source')).body.elements;
    expect(reason.text.content).toBe(j.error);
    expect(actions.columns[0].elements[0].behaviors[0].value).toMatchObject({ job_id: j.id, actor: j.actor });
  });

  it('anchors an old reply, excludes later turns, deleted and foreign messages', () => {
    const msg = (id: string, at: number) => ({ message_id: id, chat_id: input.chat, create_time: String(at),
      msg_type: 'text', body: { content: JSON.stringify({ text: id }) } });
    const messages = [msg('om_question', 9), msg('earlier', 1), msg('context', 55), msg('later', 81),
      { ...msg('gone', 56), deleted: true }, { ...msg('foreign', 51), chat_id: 'oc_x' }];
    const answer = msg(input.message, 39);
    const context = captureMaterial(job(), messages, answer, [input.input]);
    expect(context.answer).toBe(input.message);
    expect(context.question.map(m => m.id)).toEqual(['om_question']);
    expect(context.history.map(m => m.id)).toEqual(['context']);
    input.settings.scope = 'turn';
    expect(captureMaterial(job(), messages, answer, [input.input]).history).toEqual([]);
    expect(() => captureMaterial(job(), messages, answer, ['missing'])).toThrow();
  });
});

describe('durable capture', () => {
  function workers(): CaptureSteps {
    return { allowed: () => true, summarize: vi.fn(async () => draft), append: vi.fn(async j => appendMarkdown(j, 'source')), notify: vi.fn(async () => {}) };
  }
  it('deduplicates multiple operators across restart and keeps different turns', async () => {
    const steps = workers();
    let q = new CaptureQueue(dir, input.app, steps);
    q.enqueue(input);
    q.enqueue({ ...input, actor: 'ou_b' });
    q.enqueue({ ...input, turn: 'turn2' });
    await Promise.resolve();
    expect(steps.summarize).toHaveBeenCalledTimes(1);
    await q.close();
    q = new CaptureQueue(dir, input.app, steps);
    expect(q.enqueue(input)).toBe('done');
    await q.close();
    expect(steps.summarize).toHaveBeenCalledTimes(2);
    expect(readFileSync(input.target, 'utf8').split(draft.title)).toHaveLength(3);
  });

  it('checks access before starting and after the model returns', async () => {
    const steps = workers();
    let allowed = false;
    steps.allowed = () => allowed;
    const q = new CaptureQueue(dir, input.app, steps);
    expect(() => q.enqueue(input)).toThrow();
    allowed = true;
    q.enqueue(input);
    await Promise.resolve();
    expect(steps.summarize).toHaveBeenCalledTimes(1);
    allowed = false;
    await q.close();
    expect(steps.append).not.toHaveBeenCalled();
    expect(steps.notify).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
  });

  it('reuses the draft and reconciles a lost receipt on retry', async () => {
    const steps = workers();
    let id = '';
    vi.mocked(steps.append).mockImplementationOnce(async j => {
      id = j.id;
      appendMarkdown(j, 'source');
      throw new Error('lost');
    });
    let q = new CaptureQueue(dir, input.app, steps);
    q.enqueue(input);
    await q.close();
    q = new CaptureQueue(dir, input.app, steps);
    steps.allowed = () => false;
    expect(() => q.retry(id, input.actor)).toThrow();
    steps.allowed = () => true;
    q.retry(id, input.actor);
    await q.close();
    expect(steps.summarize).toHaveBeenCalledTimes(1);
    expect(steps.append).toHaveBeenCalledTimes(2);
    expect(readFileSync(input.target, 'utf8').split(draft.title)).toHaveLength(2);
  });

  it.each(['markdown', 'docx'] as const)('never previews an unwritten draft after a lost %s acknowledgement and a scope change', async destination => {
    const steps = workers();
    input.settings.destination = destination;
    if (destination === 'docx') input.target = input.settings.target = 'https://test.feishu.cn/docx/Doc';
    let content = '';
    let posts = 0;
    const api = async (method: string, _url: string, _params: unknown, data: any) => {
      if (method === 'GET') return { content };
      posts++;
      content += data.children.at(-1).text.elements.at(-1).text_run.content;
      return { children: [{ block_id: 'saved-heading' }] };
    };
    const replacement = { title: 'unsaved title', body: 'unsaved body' };
    steps.summarize = async j => j.settings.scope === 'turn' ? replacement : draft;
    let loseAck = true;
    steps.append = async j => {
      const result = destination === 'markdown' ? appendMarkdown(j, 'source') : await appendDocument(j, 'source', api, () => true);
      if (loseAck) { loseAck = false; throw new Error('lost'); }
      return result;
    };
    const cards: string[] = [];
    steps.notify = async j => { cards.push(captureResultCard(j, 'source')); };
    const first = new CaptureQueue(dir, input.app, steps);
    first.enqueue(input);
    await first.close();
    expect(cards[0]).toContain('knowledge_retry');
    const changed = { ...input, settings: { ...input.settings, scope: 'turn' as const } };
    const retry = new CaptureQueue(dir, input.app, steps);
    retry.enqueue(changed);
    await retry.close();
    const reopened = new CaptureQueue(dir, input.app, steps);
    expect(reopened.enqueue(changed)).toBe('done');
    await reopened.close();
    expect(cards).toHaveLength(3);
    for (const card of cards.slice(1)) {
      expect(card).toContain('已收录过');
      expect(card).not.toContain('unsaved');
      expect(card).not.toContain('knowledge_retry');
      expect(card).toContain(input.settings.target);
    }
    if (destination === 'markdown') {
      const saved = readFileSync(input.target, 'utf8');
      expect(saved.split(draft.title)).toHaveLength(2);
      expect(saved).not.toContain(replacement.body);
    } else expect(posts).toBe(1);

    const fresh = new CaptureQueue(dir, input.app, steps);
    fresh.enqueue({ ...input, turn: 'fresh' });
    await fresh.close();
    const savedCard = JSON.parse(cards.at(-1)!);
    expect(savedCard.header.title.content).toContain(draft.title);
    expect(savedCard.body.elements[0].text.content).toContain('对比编译时间');
    if (destination === 'docx') expect(cards.at(-1)).toContain(input.target + '#saved-heading');
  });

  it('drains a request submitted immediately after an empty boot recovery', async () => {
    const steps = workers();
    const q = new CaptureQueue(dir, input.app, steps);
    q.recover();
    q.enqueue(input);
    await q.close();
    expect(steps.append).toHaveBeenCalledTimes(1);
  });

  it('replays a missed success notice on restart without rewriting', async () => {
    const steps = workers();
    vi.mocked(steps.notify).mockRejectedValueOnce(new Error('offline'));
    let q = new CaptureQueue(dir, input.app, steps);
    q.enqueue(input);
    await q.close();
    q = new CaptureQueue(dir, input.app, steps);
    q.recover();
    await q.close();
    expect(steps.notify).toHaveBeenCalledTimes(2);
    expect(steps.append).toHaveBeenCalledTimes(1);
  });

  it('resumes interrupted writes at boot', async () => {
    const steps = workers();
    const q = new CaptureQueue(dir, input.app, steps);
    const db = openDatabaseSyncOrThrow(join(dir, 'knowledge-capture.sqlite'));
    db.prepare("INSERT INTO captures VALUES (?, ?, 'running', ?)").run(job().id, input.app, JSON.stringify(job()));
    db.prepare("INSERT INTO captures VALUES (?, ?, 'running', ?)").run('other', 'cli_other', JSON.stringify(job()));
    q.recover();
    await q.close();
    expect(db.prepare("SELECT state FROM captures WHERE app='cli_other'").get()).toMatchObject({ state: 'running' });
    db.close();
    expect(steps.summarize).not.toHaveBeenCalled();
    expect(readFileSync(input.target, 'utf8')).toContain(draft.body);
  });

  it('keeps Markdown provenance after the body and omits the platform message id', () => {
    appendMarkdown(job(), 'https://example.com/source');
    const text = readFileSync(input.target, 'utf8');
    expect(text).toContain(draft.body);
    expect(text.indexOf('https://example.com/source')).toBeGreaterThan(text.indexOf(draft.body));
    expect(text).not.toContain(input.message);
  });

  it('appends to a resolved wiki document only once when POST fails after write', async () => {
    const j = { ...job(), target: 'https://test.feishu.cn/wiki/Wiki' };
    let content = '';
    let posts = 0;
    const api = async (method: string, url: string, params: any, data: any) => {
      if (url.includes('get_node')) return { node: { obj_type: 'docx', obj_token: 'Doc' } };
      if (method === 'GET') return { content };
      expect(url).toBe('docx/v1/documents/Doc/blocks/Doc/children');
      expect(params.client_token).toBeTruthy();
      expect(data.index).toBe(-1);
      expect(data.children[0].heading2.elements[0].text_run.content).toBe(draft.title);
      posts++;
      const footer = data.children.at(-1).text.elements;
      expect(footer.find((el: any) => el.text_run.text_element_style?.link)?.text_run.text_element_style.link.url).toBe('source');
      expect(JSON.stringify(data.children)).not.toContain(j.message);
      content = footer.map((el: any) => el.text_run.content).join('');
      throw new Error('lost response');
    };
    await expect(appendDocument(j, 'source', api, () => false)).rejects.toThrow();
    expect(posts).toBe(0);
    await expect(appendDocument(j, 'source', api, () => true)).rejects.toThrow('lost response');
    await expect(appendDocument(j, 'source', api, () => true)).resolves.toEqual({ receipt: j.target, existing: true });
    expect(posts).toBe(1);
  });
});
