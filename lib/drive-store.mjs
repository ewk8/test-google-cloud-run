import crypto from 'node:crypto';
import { encryptToken, decryptToken } from './auth.mjs';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const TEXT_PREVIEW_LIMIT = 4000;

export class GoogleDriveStore {
  constructor(config) {
    this.clientId = (config.clientId || '').trim();
    this.clientSecret = (config.clientSecret || '').trim();
    this.refreshToken = (config.refreshToken || '').trim();
    this.folderName = (config.folderName || 'good-tools').trim();
    this.explicitFolderId = (config.folderId || '').trim();
    this.tokenSecret = config.tokenSecret || '';

    this.cachedAccessToken = null;
    this.tokenExpiresAt = 0;
    this.cachedFolderId = this.explicitFolderId || null;
  }

  getMissingConfig() {
    const missing = [];
    if (!this.clientId) missing.push('GOOGLE_CLIENT_ID');
    if (!this.clientSecret) missing.push('GOOGLE_CLIENT_SECRET');
    if (!this.refreshToken) missing.push('GOOGLE_REFRESH_TOKEN');
    return missing;
  }

  isConfigured() {
    return this.getMissingConfig().length === 0;
  }

  getInfo() {
    return {
      mode: 'google-drive',
      folderName: this.folderName,
      configured: this.isConfigured(),
      missing: this.getMissingConfig(),
    };
  }

  async getAccessToken() {
    if (this.cachedAccessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.cachedAccessToken;
    }

    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: this.refreshToken,
      grant_type: 'refresh_token',
    });

    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google OAuth token refresh failed (${res.status}): ${errText}`);
    }

    const data = await res.json();
    this.cachedAccessToken = data.access_token;
    this.tokenExpiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    return this.cachedAccessToken;
  }

  async authHeaders(extra = {}) {
    const token = await this.getAccessToken();
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  async getFolderId() {
    if (this.cachedFolderId) return this.cachedFolderId;

    const escaped = this.folderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = `name = '${escaped}' and mimeType = '${FOLDER_MIME}' and 'root' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name)',
      pageSize: '5',
      spaces: 'drive',
    });

    const searchRes = await fetch(`${DRIVE_API}/files?${params}`, {
      headers: await this.authHeaders(),
    });
    if (!searchRes.ok) {
      throw new Error(`Failed to locate Drive folder (${searchRes.status}): ${await searchRes.text()}`);
    }
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      this.cachedFolderId = searchData.files[0].id;
      return this.cachedFolderId;
    }

    // Create folder in root of My Drive
    const createRes = await fetch(`${DRIVE_API}/files?fields=id,name`, {
      method: 'POST',
      headers: await this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name: this.folderName,
        mimeType: FOLDER_MIME,
      }),
    });
    if (!createRes.ok) {
      throw new Error(`Failed to create Drive folder '${this.folderName}' (${createRes.status}): ${await createRes.text()}`);
    }
    const created = await createRes.json();
    this.cachedFolderId = created.id;
    return this.cachedFolderId;
  }

  formatFileItem(file) {
    const appProps = file.appProperties || {};
    const mimeType = file.mimeType || 'application/octet-stream';
    let kind = appProps.dropType || 'file';
    if (!appProps.dropType) {
      if (mimeType.startsWith('image/')) kind = 'image';
      else kind = 'file';
    }

    const isText = kind === 'text';
    const textPreview = isText ? (file.description || '') : '';
    const textTruncated = isText && appProps.truncated === '1';

    return {
      id: file.id,
      kind,
      name: file.name,
      mimeType,
      size: Number(file.size || 0),
      createdTime: file.createdTime,
      text: textPreview,
      textTruncated,
    };
  }

  async listItems(limit = 100) {
    const folderId = await this.getFolderId();
    const q = `'${folderId}' in parents and trashed = false and mimeType != '${FOLDER_MIME}'`;
    const params = new URLSearchParams({
      q,
      orderBy: 'createdTime desc',
      pageSize: String(Math.min(Math.max(limit, 1), 200)),
      fields: 'files(id,name,mimeType,size,createdTime,description,appProperties)',
    });

    const res = await fetch(`${DRIVE_API}/files?${params}`, {
      headers: await this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Failed to list Drive files (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    return (data.files || []).map((f) => this.formatFileItem(f));
  }

  async createTextItem(content) {
    const folderId = await this.getFolderId();
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 15);
    const filename = `note-${stamp}.txt`;
    const isTruncated = content.length > TEXT_PREVIEW_LIMIT;
    const preview = isTruncated ? content.slice(0, TEXT_PREVIEW_LIMIT) : content;

    const metadata = {
      name: filename,
      mimeType: 'text/plain; charset=utf-8',
      parents: [folderId],
      description: preview,
      appProperties: {
        dropType: 'text',
        truncated: isTruncated ? '1' : '0',
      },
    };

    const boundary = `drop_${crypto.randomBytes(12).toString('hex')}`;
    const bodyParts = [
      `--${boundary}\r\n`,
      'Content-Type: application/json; charset=UTF-8\r\n\r\n',
      JSON.stringify(metadata),
      `\r\n--${boundary}\r\n`,
      'Content-Type: text/plain; charset=UTF-8\r\n\r\n',
      content,
      `\r\n--${boundary}--\r\n`,
    ].join('');

    const res = await fetch(
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,mimeType,size,createdTime,description,appProperties`,
      {
        method: 'POST',
        headers: await this.authHeaders({
          'Content-Type': `multipart/related; boundary=${boundary}`,
        }),
        body: bodyParts,
      },
    );

    if (!res.ok) {
      throw new Error(`Failed to save text to Drive (${res.status}): ${await res.text()}`);
    }

    const file = await res.json();
    return this.formatFileItem(file);
  }

  async initFileUpload({ name, mimeType, size }) {
    const folderId = await this.getFolderId();
    const safeName = (name || `file-${Date.now()}`).replace(/[\r\n]/g, ' ').slice(0, 200);
    const contentType = mimeType || 'application/octet-stream';
    const dropType = contentType.startsWith('image/') ? 'image' : 'file';

    const metadata = {
      name: safeName,
      mimeType: contentType,
      parents: [folderId],
      appProperties: {
        dropType,
      },
    };

    const headers = await this.authHeaders({
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': contentType,
    });
    if (Number.isFinite(size) && size >= 0) {
      headers['X-Upload-Content-Length'] = String(size);
    }

    const res = await fetch(
      `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,mimeType,size,createdTime,description,appProperties`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(metadata),
      },
    );

    if (!res.ok) {
      throw new Error(`Failed to initiate Drive upload (${res.status}): ${await res.text()}`);
    }

    const sessionUri = res.headers.get('location');
    if (!sessionUri) {
      throw new Error('Google Drive did not return a resumable upload session URI');
    }

    const uploadToken = encryptToken(
      { uri: sessionUri, mimeType: contentType, exp: Date.now() + 2 * 60 * 60 * 1000 },
      this.tokenSecret,
    );

    return { uploadToken };
  }

  async uploadFileChunk({ uploadToken, chunkBuffer, contentRange }) {
    const session = decryptToken(uploadToken, this.tokenSecret);
    if (!session.uri || Date.now() > session.exp) {
      throw new Error('Upload session expired, please retry');
    }

    const headers = {
      'Content-Type': session.mimeType || 'application/octet-stream',
      'Content-Length': String(chunkBuffer.length),
    };
    if (contentRange) {
      headers['Content-Range'] = contentRange;
    }

    const res = await fetch(session.uri, {
      method: 'PUT',
      headers,
      body: chunkBuffer,
      redirect: 'manual',
    });

    if (res.status === 308) {
      return { done: false, range: res.headers.get('range') || null };
    }

    if (res.status === 200 || res.status === 201) {
      const file = await res.json();
      return { done: true, item: this.formatFileItem(file) };
    }

    throw new Error(`Drive chunk upload failed (${res.status}): ${await res.text()}`);
  }

  async getFileMeta(fileId) {
    const folderId = await this.getFolderId();
    const res = await fetch(
      `${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,parents,trashed,createdTime`,
      { headers: await this.authHeaders() },
    );

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Failed to read file metadata (${res.status}): ${await res.text()}`);
    }

    const meta = await res.json();
    if (meta.trashed || !Array.isArray(meta.parents) || !meta.parents.includes(folderId)) {
      return null;
    }
    return meta;
  }

  async openFileStream(fileId, rangeHeader) {
    const meta = await this.getFileMeta(fileId);
    if (!meta) return null;

    const headers = await this.authHeaders();
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }

    const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers,
    });

    if (!res.ok && res.status !== 206) {
      throw new Error(`Failed to stream file from Drive (${res.status}): ${await res.text()}`);
    }

    return {
      meta,
      status: res.status,
      contentLength: res.headers.get('content-length'),
      contentRange: res.headers.get('content-range'),
      body: res.body,
    };
  }

  async deleteItem(fileId) {
    const meta = await this.getFileMeta(fileId);
    if (!meta) return false;

    const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: await this.authHeaders(),
    });

    if (res.status === 204 || res.status === 200) return true;
    if (res.status === 404) return false;
    throw new Error(`Failed to delete Drive file (${res.status}): ${await res.text()}`);
  }
}
