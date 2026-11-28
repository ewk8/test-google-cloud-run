import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { encryptToken, decryptToken } from './auth.mjs';

const TEXT_PREVIEW_LIMIT = 4000;

export class LocalDevStore {
  constructor(baseDir, tokenSecret) {
    this.baseDir = baseDir;
    this.tokenSecret = tokenSecret;
    this.metaPath = path.join(baseDir, '_meta.json');
    fs.mkdirSync(baseDir, { recursive: true });
    if (!fs.existsSync(this.metaPath)) {
      fs.writeFileSync(this.metaPath, '[]', 'utf8');
    }
  }

  isConfigured() {
    return true;
  }

  getInfo() {
    return {
      mode: 'local-dev',
      folderName: 'good-tools (local dev)',
      configured: true,
      missing: [],
    };
  }

  readAll() {
    return JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
  }

  writeAll(items) {
    fs.writeFileSync(this.metaPath, JSON.stringify(items, null, 2), 'utf8');
  }

  async listItems(limit = 100) {
    return this.readAll().slice(0, limit);
  }

  async createTextItem(content) {
    const id = crypto.randomUUID();
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    const name = `note-${stamp}.txt`;
    const filePath = path.join(this.baseDir, id);
    const buf = Buffer.from(content, 'utf8');
    fs.writeFileSync(filePath, buf);

    const isTruncated = content.length > TEXT_PREVIEW_LIMIT;
    const item = {
      id,
      kind: 'text',
      name,
      mimeType: 'text/plain; charset=utf-8',
      size: buf.length,
      createdTime: new Date().toISOString(),
      text: isTruncated ? content.slice(0, TEXT_PREVIEW_LIMIT) : content,
      textTruncated: isTruncated,
    };
    const items = this.readAll();
    items.unshift(item);
    this.writeAll(items);
    return item;
  }

  async initFileUpload({ name, mimeType, size }) {
    const id = crypto.randomUUID();
    const safeName = (name || `file-${Date.now()}`).replace(/[\r\n]/g, ' ').slice(0, 200);
    const contentType = mimeType || 'application/octet-stream';
    const filePath = path.join(this.baseDir, id);
    fs.writeFileSync(filePath, Buffer.alloc(0));

    const uploadToken = encryptToken(
      { id, name: safeName, mimeType: contentType, size: Number(size || 0), exp: Date.now() + 3600_000 },
      this.tokenSecret,
    );
    return { uploadToken };
  }

  async uploadFileChunk({ uploadToken, chunkBuffer, contentRange }) {
    const session = decryptToken(uploadToken, this.tokenSecret);
    if (!session.id || Date.now() > session.exp) {
      throw new Error('Upload session expired');
    }
    const filePath = path.join(this.baseDir, session.id);
    fs.appendFileSync(filePath, chunkBuffer);

    let isLast = true;
    if (contentRange) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
      if (m) {
        const end = Number(m[2]);
        const total = Number(m[3]);
        isLast = end + 1 >= total;
      }
    }

    if (!isLast) {
      return { done: false };
    }

    const stat = fs.statSync(filePath);
    const item = {
      id: session.id,
      kind: session.mimeType.startsWith('image/') ? 'image' : 'file',
      name: session.name,
      mimeType: session.mimeType,
      size: stat.size,
      createdTime: new Date().toISOString(),
      text: '',
      textTruncated: false,
    };
    const items = this.readAll();
    items.unshift(item);
    this.writeAll(items);
    return { done: true, item };
  }

  async openFileStream(fileId, rangeHeader) {
    const item = this.readAll().find((x) => x.id === fileId);
    if (!item) return null;
    const filePath = path.join(this.baseDir, fileId);
    if (!fs.existsSync(filePath)) return null;

    const totalSize = fs.statSync(filePath).size;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), totalSize - 1) : totalSize - 1;
        if (start <= end && start < totalSize) {
          const nodeStream = fs.createReadStream(filePath, { start, end });
          return {
            meta: item,
            status: 206,
            contentLength: String(end - start + 1),
            contentRange: `bytes ${start}-${end}/${totalSize}`,
            body: Readable.toWeb(nodeStream),
          };
        }
      }
    }

    const nodeStream = fs.createReadStream(filePath);
    return {
      meta: item,
      status: 200,
      contentLength: String(totalSize),
      contentRange: null,
      body: Readable.toWeb(nodeStream),
    };
  }

  async deleteItem(fileId) {
    const items = this.readAll();
    const idx = items.findIndex((x) => x.id === fileId);
    if (idx === -1) return false;
    items.splice(idx, 1);
    this.writeAll(items);
    const filePath = path.join(this.baseDir, fileId);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return true;
  }
}
