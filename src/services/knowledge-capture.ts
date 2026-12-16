import { effectiveDefaultWorkingDir, getBot, getBotBrand } from '../bot-registry.js';
import { config } from '../config.js';
import { sendEphemeralCard, sendUserMessage } from '../im/lark/client.js';
import { isBotAdmin } from '../im/lark/grant-owner.js';
import { chatAppLink } from '../im/lark/lark-hosts.js';
import { captureResultCard } from '../im/lark/knowledge-capture-card.js';
import { expandHomePath } from '../utils/working-dir.js';
import { logger } from '../utils/logger.js';
import { captureEnabled, type KnowledgeCapture } from './knowledge-capture-config.js';
import { checkCaptureModel, summarizeCapture } from './knowledge-capture-context.js';
import { CaptureError, CaptureQueue, type CaptureJob, type CaptureRequest } from './knowledge-capture-queue.js';
import { appendDocument, appendMarkdown, documentPath, documentRequest, markdownPath } from './knowledge-capture-storage.js';
import { getSkillFeedbackStore } from './skill-feedback-store.js';

function targetFor(app: string, settings: KnowledgeCapture) {
  if (settings.destination === 'docx') return settings.target;
  const bot = getBot(app).config;
  const dir = effectiveDefaultWorkingDir(bot) || bot.workingDir;
  if (!dir) throw new CaptureError('请先为 Bot 设置默认工作目录');
  try { return markdownPath(expandHomePath(dir), settings.target); }
  catch { throw new CaptureError('请检查工作区目录、Markdown 路径与写入权限'); }
}

export async function checkCaptureTarget(app: string, settings: KnowledgeCapture) {
  checkCaptureModel(app);
  const target = targetFor(app, settings);
  if (settings.destination === 'docx') {
    try {
      const request = documentRequest(app);
      await request('GET', await documentPath(target, request) + '/raw_content');
    } catch { throw new CaptureError('请检查云文档链接和机器人读取权限，追加时还需要编辑权限'); }
  }
}

const source = (job: CaptureJob) => chatAppLink(job.chat, getBotBrand(job.app));

export async function notifyCapture(job: CaptureJob, ephemeral = sendEphemeralCard, direct = sendUserMessage) {
  const card = captureResultCard(job, source(job));
  if (!job.dm) {
    try { await ephemeral(job.app, job.chat, job.actor, card); return; }
    catch { /* Topic chats do not accept ephemeral cards. */ }
  }
  await direct(job.app, job.actor, card, 'interactive');
}

const queues = new Map<string, CaptureQueue>();
function allowed(job: CaptureRequest) {
  const current = getBot(job.app).config.knowledgeCapture;
  return isBotAdmin(job.app, job.actor) && captureEnabled(current, job.dm)
    && current.scope === job.settings.scope && current.prompt === job.settings.prompt
    && current.destination === job.settings.destination && targetFor(job.app, current) === job.target;
}

function queue(app: string) {
  let q = queues.get(app);
  if (!q) {
    q = new CaptureQueue(config.session.dataDir, app, {
      allowed,
      summarize: summarizeCapture,
      append: async job => job.settings.destination === 'markdown'
        ? appendMarkdown(job, source(job)) : appendDocument(job, source(job), documentRequest(app), () => allowed(job)),
      notify: notifyCapture,
    });
    queues.set(app, q);
    q.recover();
  }
  return q;
}

export function recoverCaptures(app: string) {
  try { queue(app); }
  catch { logger.warn('[knowledge-capture] Unable to recover queue for ' + app); }
}

export async function handleCapture(app: string, actor: string, message: string | undefined, chat: string | undefined, value: Record<string, string>) {
  try {
    if (value.action === 'knowledge_retry') {
      if (actor !== value.actor) throw new CaptureError('请使用自己的收录结果卡片');
      queue(app).retry(value.job_id, actor);
    } else {
      if (!message) throw new CaptureError('找不到原回复');
      const store = await getSkillFeedbackStore(config.session.dataDir);
      const d = await store.findDeliveryByPlatformMessage('lark', app, message);
      const anchor = d?.context?.capture as ReturnType<typeof import('./knowledge-capture-anchor.js').captureAnchor> | undefined;
      if (!d?.sessionId || !d.turnId || !d.chatId || d.botAppId !== app || (chat && chat !== d.chatId)
        || !anchor || !anchor.start) throw new CaptureError('原回复记录不可用，请稍后重试');
      const settings = getBot(app).config.knowledgeCapture;
      if (!captureEnabled(settings, anchor.dm)) throw new CaptureError('当前会话未开启知识沉淀');
      const state = queue(app).enqueue({
        app, actor, message, settings, target: targetFor(app, settings), session: d.sessionId, turn: d.turnId,
        chat: d.chatId, root: anchor.thread && d.topicRootId?.startsWith('om_') ? d.topicRootId : undefined,
        ...anchor, end: Date.parse(d.createdAt),
      });
      if (state === 'done') return { toast: { type: 'info', content: '已收录，正在发送已有结果' } };
      if (state === 'running') return { toast: { type: 'info', content: '正在收录，请勿重复点击' } };
    }
    return { toast: { type: 'success', content: '已开始收录，完成后将通知你' } };
  } catch (error) {
    return { toast: { type: 'error', content: error instanceof CaptureError ? error.message : '暂时无法收录，请稍后重试' } };
  }
}
