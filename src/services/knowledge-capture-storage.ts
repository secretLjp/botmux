import { accessSync, closeSync, openSync, appendFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { getBotClient } from '../bot-registry.js';
import { CaptureError, type CaptureJob } from './knowledge-capture-queue.js';

export function markdownPath(directory: string, target: string) {
  const root = realpathSync(directory);
  const file = resolve(root, target);
  let parent = dirname(file);
  while (!existsSync(parent)) parent = dirname(parent);
  if (relative(root, realpathSync(parent)).startsWith('..')
    || (existsSync(file) && !lstatSync(file).isFile())) throw new CaptureError('请使用工作区内的普通 Markdown 文件');
  accessSync(existsSync(file) ? file : parent, constants.W_OK);
  return file;
}

function marker(job: CaptureJob) {
  return '收录编号 ' + job.id.slice(0, 20);
}

function captureTime(at: number) {
  return new Date(at).toLocaleString('sv-SE', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

export function appendMarkdown(job: CaptureJob, source: string) {
  const path = job.target;
  const stamp = '<!-- ' + marker(job) + ' -->';
  const saved = () => existsSync(path) && readFileSync(path, 'utf8').includes(stamp);
  if (saved()) return { receipt: path, existing: true };
  mkdirSync(dirname(path), { recursive: true });
  const { title, body } = job.draft!;
  const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { appendFileSync(fd, `\n\n## ${title}\n\n${body}\n\n> ${captureTime(job.at)} · [原会话](${source})\n\n${stamp}\n`); } finally { closeSync(fd); }
  if (!saved()) throw new CaptureError('未能确认 Markdown 写入结果');
  return { receipt: path, existing: false };
}

type Request = (method: 'GET' | 'POST', url: string, params?: Record<string, unknown>, data?: Record<string, unknown>) => Promise<any>;

export function documentRequest(app: string): Request {
  return async (method, url, params, data) => {
    const res = await getBotClient(app).request({ method, url: '/open-apis/' + url, params, data });
    if (res.code !== 0 || !res.data) throw new CaptureError('无法访问云文档，请检查应用权限及机器人文档权限');
    return res.data;
  };
}

export async function documentPath(target: string, request: Request) {
  const [, kind, token] = new URL(target).pathname.split('/');
  if (kind === 'docx') return 'docx/v1/documents/' + token;
  const { node } = await request('GET', 'wiki/v2/spaces/get_node', { token });
  if (node?.obj_type !== 'docx' || !node.obj_token) throw new CaptureError('请选择知识库中的新版云文档');
  return 'docx/v1/documents/' + node.obj_token;
}

function block(type: 'heading2' | 'heading3' | 'text' | 'bullet', line: string) {
  const elements = line.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/).filter(Boolean).map(part => {
    const ref = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (ref) return { text_run: { content: ref[1], text_element_style: { link: { url: ref[2] } } } };
    if (part.startsWith('**') && part.endsWith('**')) return { text_run: { content: part.slice(2, -2), text_element_style: { bold: true } } };
    return { text_run: { content: part } };
  });
  return { block_type: { heading2: 4, heading3: 5, text: 2, bullet: 12 }[type], [type]: { elements } };
}

export async function appendDocument(job: CaptureJob, source: string, request: Request, allowed: () => boolean) {
  const path = await documentPath(job.target, request);
  const stamp = marker(job);
  const saved = async () => {
    const { content } = await request('GET', path + '/raw_content');
    if (typeof content !== 'string') throw new CaptureError('无法核对云文档，请检查机器人读取权限');
    return content.includes(stamp);
  };
  if (await saved()) return { receipt: job.target, existing: true };
  const { title, body } = job.draft!;
  const lines = body.split('\n').map(line => line.trim()).filter(Boolean);
  const children = [
    block('heading2', title),
    ...lines.map(line => /^#+\s/.test(line) ? block('heading3', line.replace(/^#+\s+/, ''))
      : /^[-*]\s/.test(line) ? block('bullet', line.slice(2)) : block('text', line)),
    { block_type: 2, text: { elements: [
      { text_run: { content: captureTime(job.at) + '  ·  ', text_element_style: { text_color: 7 } } },
      { text_run: { content: '原会话', text_element_style: { link: { url: source } } } },
      { text_run: { content: '  ·  ' + stamp, text_element_style: { text_color: 7 } } },
    ] } },
  ];
  const id = job.id;
  const token = [id.slice(0,8), id.slice(8,12), '4'+id.slice(13,16), '8'+id.slice(17,20), id.slice(20,32)].join('-');
  if (!allowed()) throw new CaptureError('收录配置或协管权限已变更，未写入文档');
  const result = await request('POST', path + '/blocks/' + path.split('/').pop() + '/children',
    { document_revision_id: -1, client_token: token }, { index: -1, children });
  if (!await saved()) throw new CaptureError('写入后暂未读到收录编号，请稍后重试');
  const anchor = result.children?.[0]?.block_id;
  return { receipt: anchor ? job.target + '#' + anchor : job.target, existing: false };
}
