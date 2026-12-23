// src/panel/open-bridge-image.ts — 把对话里的图片（blob/data URL）落到磁盘并用 VS Code 的图片预览打开
// DSH 的对话图片在 iframe 内是 blob: URL（历史消息加载时由前端用附件字节创建），
// 扩展宿主拿不到浏览器 blob，因此由桥接在 iframe 内把它读成 data URL 再转发过来。
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import * as vscode from 'vscode';

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

/** 解析 `data:image/...;base64,...`；不是 base64 图片 data URL 或内容为空时返回 null。 */
export function decodeImageDataUrl(dataUrl: string): { bytes: Buffer; ext: string } | null {
  if (typeof dataUrl !== 'string') return null;
  const comma = dataUrl.indexOf(',');
  if (comma <= 0) return null;
  const header = dataUrl.slice(0, comma);
  const match = /^data:(image\/[a-z0-9.+-]+);base64$/i.exec(header);
  if (match === null) return null;
  const mime = match[1].toLowerCase();
  const ext = MIME_EXTENSIONS[mime] ?? (mime.split('/')[1]?.replace(/[^a-z0-9]/g, '').slice(0, 12) || 'img');
  let bytes: Buffer;
  try {
    bytes = Buffer.from(dataUrl.slice(comma + 1), 'base64');
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  return { bytes, ext };
}

/**
 * 把图片字节写到持久缓存目录，并用 VS Code 的图片预览打开（`vscode.open`：图片 → 内置图片预览，
 * 不会像 `showTextDocument` 那样报“binary file cannot be opened as text”）。
 * 文件名按内容哈希去重：同一张图反复点击复用同一个文件，不会不断堆积重复副本。
 *
 * @param imagesDir 缓存目录（生产为 globalStorageUri/images）
 * @returns 解析/写入成功并已发出打开命令返回 true；data URL 无效返回 false
 */
export async function openBridgeImage(dataUrl: string, imagesDir: string): Promise<boolean> {
  const decoded = decodeImageDataUrl(dataUrl);
  if (decoded === null) return false;
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(imagesDir));
  const digest = createHash('sha1').update(decoded.bytes).digest('hex').slice(0, 20);
  const file = join(imagesDir, `dsh-image-${digest}.${decoded.ext}`);
  await vscode.workspace.fs.writeFile(vscode.Uri.file(file), decoded.bytes);
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), { preview: true });
  return true;
}
