import { buildReplyCardChromeRow, REPLY_CARD_ACTIONS_ELEMENT_ID } from './reply-card-actions.js';
import type { CaptureJob } from '../../services/knowledge-capture-queue.js';

export function attachCaptureButton(raw: string, english = false): string {
  const card = JSON.parse(raw);
  const elements = card.body?.elements;
  if (!Array.isArray(elements)) return raw;
  const button = { tag: 'button', size: 'small', type: 'default',
    text: { tag: 'plain_text', content: english ? '⭐ Save' : '⭐ 收录' },
    behaviors: [{ type: 'callback', value: { action: 'knowledge_capture' } }] };
  const row = elements.find(el => el.element_id === REPLY_CARD_ACTIONS_ELEMENT_ID);
  if (row?.columns) {
    const menu = row.columns.findIndex((col: any) => col.elements?.some((item: any) => item.tag === 'overflow'));
    row.columns.splice(menu < 0 ? row.columns.length : menu, 0,
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [button] });
  } else {
    const i = elements.findIndex(el => el.element_id === 'botmux_reply_footer');
    const chrome = buildReplyCardChromeRow({ footer: i < 0 ? null : { element: elements[i] }, controls: [button] });
    if (i < 0) elements.push(chrome);
    else elements[i] = chrome;
  }
  return JSON.stringify(card);
}

// Show the saved text as plain text so model output cannot add interactive card markup.
function capturePreview(body: string) {
  const text = body.split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^#+\s|^```/.test(line))
    .map(line => line.replace(/^[-*]\s+|^>\s+/, '').replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1').replace(/\*\*|`/g, ''))
    .join('\n');
  const chars = Array.from(text || body);
  return chars.length > 180 ? chars.slice(0, 180).join('').trimEnd() + '…' : chars.join('');
}

export function captureResultCard(job: CaptureJob, source: string) {
  const controls: unknown[] = [];
  if (job.error) {
    controls.push({ tag: 'button', text: { tag: 'plain_text', content: '重试' },
      behaviors: [{ type: 'callback', value: { action: 'knowledge_retry', job_id: job.id, actor: job.actor } }] });
  } else if (job.settings.destination === 'docx') {
    controls.push({ tag: 'button', type: 'primary', text: { tag: 'plain_text', content: '查看收录' },
      behaviors: [{ type: 'open_url', default_url: job.receipt }] });
  }
  controls.push({ tag: 'button', text: { tag: 'plain_text', content: '原会话' },
    behaviors: [{ type: 'open_url', default_url: source }] });
  const subtitle = job.settings.destination === 'markdown'
    ? job.settings.name + ' · ' + job.settings.target : job.settings.name;
  return JSON.stringify({
    schema: '2.0',
    header: {
      template: job.error ? 'orange' : 'green',
      title: { tag: 'plain_text', content: job.error ? '收录未完成' : job.draft ? '已收录 · ' + job.draft.title : '已收录过' },
      subtitle: { tag: 'plain_text', content: subtitle },
    },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: job.error ?? (job.draft
        ? capturePreview(job.draft.body) : '目标中已有这条记录，已保留原文，本次没有重复写入。') } },
      { tag: 'column_set', flex_mode: 'flow', columns: controls.map(button => ({
        tag: 'column', width: 'auto', elements: [button],
      })) },
    ] },
  });
}
