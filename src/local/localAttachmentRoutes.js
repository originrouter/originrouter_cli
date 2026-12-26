import { randomBytes } from "node:crypto";
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  ATTACHMENT_HASH, ATTACHMENT_ID, ATTACHMENT_MIME, attachmentRefForClient, isSessionAttachment, MAX_ATTACHMENT_BYTES,
} from '../attachments/sessionAttachmentStore.js';
import { readJsonBody, sendError, sendOk } from './localApiHttp.js';

const SESSION_ATTACHMENT_ROUTE = /^\/agent\/local\/sessions\/([^/]+)\/attachments(?:\/([^/]+))?$/;
const SESSION_WORKSPACE_FILE_ROUTE = /^\/agent\/local\/sessions\/([^/]+)\/workspace-file$/;
export const isLocalAttachmentPath = path => SESSION_ATTACHMENT_ROUTE.test(path);

export class LocalAttachmentGrants {
  #entries = new Map();

  issue(method, pathname, search, hash) {
    const now = Date.now();
    for (const [id, entry] of this.#entries) if (entry.expires <= now) this.#entries.delete(id);
    if (this.#entries.size >= 256) throw new Error("attachment_grant_busy");
    const token = randomBytes(32).toString("base64url");
    this.#entries.set(token, { method, pathname, search, hash, expires: now + 60_000 });
    return token;
  }

  take(req) {
    const raw = req.headers.authorization;
    if (!raw?.startsWith("Attachment ")) return false;
    const url = new URL(req.url, "http://localhost");
    if (!isLocalAttachmentPath(url.pathname)) return false;
    const token = raw.slice("Attachment ".length);
    const entry = this.#entries.get(token);
    if (!entry || entry.expires <= Date.now() || entry.method !== req.method
        || entry.pathname !== url.pathname || entry.search !== url.search
        || entry.hash !== (req.headers["x-attachment-sha256"] || "")) return false;
    this.#entries.delete(token);
    return true;
  }
}

export const DRAFT_SESSION_ID = /^ags_[a-zA-Z0-9_-]{8,60}$/;

export function initialAttachmentDraftKey(sessionId) {
  if (!DRAFT_SESSION_ID.test(sessionId)) throw new Error('invalid_attachment_draft');
  return `draft-${sessionId}`;
}

export async function handleLocalAttachmentRoute(ctx, req, res, url) {
  const wsMatch = SESSION_WORKSPACE_FILE_ROUTE.exec(url.pathname);
  if (wsMatch) {
    try {
      const sessionId = decodeURIComponent(wsMatch[1]);
      const registry = ctx.externalAgentRegistry;
      const store = ctx.attachmentStore;
      if (req.method !== 'POST') {
        sendError(res, 405, 'workspace_file_method_not_allowed');
        return true;
      }
      if (registry.isCollaborationSession(sessionId)) {
        sendError(res, 409, 'collaboration_session_only');
        return true;
      }
      if (ctx.agentCatalog?.isDeletedIdentity?.({ sessionId })) {
        sendError(res, 410, 'agent_conversation_deleted');
        return true;
      }
      const body = await readJsonBody(req, 8192);
      const filePath = typeof body?.path === 'string' ? body.path : '';
      if (!filePath.trim() || filePath.length > 4096) {
        sendError(res, 400, 'invalid_workspace_file_path');
        return true;
      }
      const { conversationId, cwd, trustedArtifactDirs } = registry.workspaceFileContext(sessionId);
      if (body?.metadataOnly === true) {
        const meta = store.statWorkspaceFile({ filePath, cwd, trustedArtifactDirs });
        sendOk(res, { metadataOnly: true, ...meta });
        return true;
      }
      const staged = store.stageWorkspaceFile({ conversationKey: conversationId, filePath, cwd, trustedArtifactDirs });
      sendOk(res, {
        attachment: attachmentRefForClient(staged.item, { local: true, preview: false }),
        relativePath: staged.relativePath,
        mtimeMs: staged.mtimeMs,
      });
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const status = {
          SESSION_NOT_FOUND: 404,
          workspace_file_unavailable: 404,
          agent_conversation_deleted: 410,
          collaboration_session_only: 409,
        }[error.code] || 400;
        sendError(res, status, status === 400 ? 'invalid_workspace_file_request' : error.code || error.message);
      }
    }
    return true;
  }
  const match = SESSION_ATTACHMENT_ROUTE.exec(url.pathname);
  if (!match) return false;
  try {
    const sessionId = decodeURIComponent(match[1]);
    const attachmentId = match[2] ? decodeURIComponent(match[2]) : null;
    const registry = ctx.externalAgentRegistry;
    const store = ctx.attachmentStore;
    if (registry.isCollaborationSession(sessionId)) {
      sendError(res, 409, 'collaboration_session_only');
      return true;
    }
    if (ctx.agentCatalog?.isDeletedIdentity?.({ sessionId })) {
      sendError(res, 410, 'agent_conversation_deleted');
      return true;
    }
    if (req.method === "POST" && attachmentId === "authorize") {
      const body = await readJsonBody(req, 2048);
      const method = body.method;
      const target = body.attachmentId;
      const draft = body.draft === true;
      const hash = body.sha256 || "";
      if ((method === "GET" && ATTACHMENT_ID.test(target) && !draft && !hash) ||
          (method === "POST" && !target && ATTACHMENT_HASH.test(hash))) {
        if (draft && !registry.has(sessionId)) initialAttachmentDraftKey(sessionId);
        else registry.attachmentConversation(sessionId);
        const pathname = url.pathname.slice(0, -"/authorize".length) + (target ? `/${target}` : "");
        sendOk(res, { token: ctx.attachmentGrants.issue(method, pathname, draft ? "?draft=1" : "", hash) });
      } else sendError(res, 400, "invalid_attachment_transfer");
      return true;
    }
    const upload = req.method === 'POST' && !attachmentId;
    const draft = upload && url.searchParams.get('draft') === '1';
    const conversationKey = draft && !registry.has(sessionId)
      ? initialAttachmentDraftKey(sessionId)
      : registry.attachmentConversation(sessionId, { scanTranscript: req.method === 'GET' && !attachmentId });
    if (upload) {
      const length = req.headers['content-length'];
      if (length != null && (!/^\d+$/.test(length) || Number(length) > MAX_ATTACHMENT_BYTES)) {
        sendError(res, 413, 'attachment_size_out_of_range');
        return true;
      }
      const name = decodeURIComponent(req.headers['x-attachment-name'] || '');
      const mime = req.headers['x-attachment-mime'];
      const id = req.headers['x-attachment-id'];
      const hash = req.headers['x-attachment-sha256'];
      if (!name || name.length > 255 || !ATTACHMENT_MIME.test(mime) || !ATTACHMENT_ID.test(id) || !ATTACHMENT_HASH.test(hash)) {
        sendError(res, 400, 'invalid_attachment_headers');
        return true;
      }
      const item = await store.stageStream({
        conversationKey, stream: req, name, mime, attachmentId: id, expectedSha256: hash, source: 'app',
      });
      sendOk(res, { attachment: attachmentRefForClient(item, { local: true }) });
    } else if (req.method === 'GET' && !attachmentId) {
      sendOk(res, { attachments: store.listAttachments(conversationKey).filter(isSessionAttachment).map(item => attachmentRefForClient(item, { local: true, preview: false })) });
    } else if (req.method === 'GET') {
      const item = store.getAttachment(conversationKey, attachmentId);
      if (!item) {
        sendError(res, 404, 'attachment_not_found');
        return true;
      }
      res.writeHead(200, {
        'Content-Type': item.ref.mime,
        'Content-Length': item.ref.size,
        'X-Attachment-Sha256': item.ref.sha256,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        'Content-Disposition': 'attachment',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Length, X-Attachment-Sha256',
      });
      await pipeline(createReadStream(item.localPath), res);
    } else sendError(res, 405, 'attachment_method_not_allowed');
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      const status = { SESSION_NOT_FOUND: 404, agent_conversation_deleted: 410, collaboration_session_only: 409 }[error.code]
        || (error.message === 'attachment_size_out_of_range' ? 413 : 400);
      sendError(res, status, status === 400 ? 'invalid_attachment_request' : error.message);
    }
  }
  return true;
}
