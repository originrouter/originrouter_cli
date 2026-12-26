import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { normalizeScheduledTask } from '../runtime/scheduledTaskRules.js';
import { isSensitiveDrivePath } from '../drive/cloudDriveClient.js';

function fail(code, message) { return Object.assign(new Error(message), {code}); }
function string(value, field, max = 191) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw fail('DEVICE_TOOL_INVALID', `${field} is invalid`);
  return value;
}
function plain(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('DEVICE_TOOL_INVALID', 'tool input is invalid');
  return structuredClone(value);
}
function sameAccount(provider, account) {
  if (provider() !== account) throw fail('DEVICE_TOOL_ACCOUNT_CHANGED','Account changed during tool request');
}
function checkSignal(signal) { if (signal?.aborted) throw fail('DEVICE_TOOL_CANCELLED','Agent tool request was cancelled'); }
function publicTarget(target) {
  if (!target) throw fail('REMOTE_ENV_NOT_FOUND','Remote target not found');
  const {credentialRef, ...safe} = target;
  return safe;
}

/** Only model-facing task/SSH operations. Target credentials and management
 * actions are intentionally absent. Every operation uses the managed Agent's
 * existing approval policy and the daemon validates state again afterwards. */
export class DeviceToolService {
  constructor({broker, registry, scheduled, remote, drive, accountProvider} = {}) {
    this.broker=broker; this.registry=registry; this.scheduled=scheduled; this.remote=remote; this.drive=drive; this.accountProvider=accountProvider;
    this.unsubscribe=registry.subscribe(({type,sessionId,payload}) => {
      if (type === 'unregistered' || (type === 'updated' && payload?.attached === false)) this.remote?.manager.closeOwner(sessionId);
    });
  }
  async approve(sessionId, operation, input, signal) {
    if (JSON.stringify(input).length > 15_000) throw fail('DEVICE_TOOL_INVALID','Tool request is too large to review');
    const result = await this.broker.authorize(sessionId,{tool:`originrouter.${operation}`,title:`OriginRouter: ${operation}`,
      prompt:'Review this device operation before allowing the Agent to continue.',input},{signal});
    sameAccount(this.accountProvider,result.account);
    checkSignal(signal);
    if (!this.registry.sessionFacts(sessionId)?.attached) throw fail('DEVICE_TOOL_SESSION_ENDED','Agent session is no longer attached');
    return result.account;
  }
  async handle(sessionId, operation, raw, {signal} = {}) {
    const input=plain(raw || {});
    const account=this.accountProvider();
    if (!this.registry.sessionFacts(sessionId)?.supportsDeviceTools) throw fail('DEVICE_TOOL_UNAVAILABLE','This Agent session does not support device tools');
    if (operation === 'scheduled.list' || operation === 'scheduled.history') {
      const taskId = input.taskId == null ? null : string(input.taskId,'task id',64);
      await this.approve(sessionId,operation,{...(taskId ? {taskId} : {})},signal); sameAccount(this.accountProvider,account);
      return this.scheduled.handle(operation === 'scheduled.list' ? 'list' : 'history', taskId ? {taskId} : {});
    }
    if (operation === 'scheduled.save') {
      const rawTask=plain(input.task);
      const launch=plain(rawTask.launch);
      // Model tools cannot submit arbitrary policy bundles or hidden fields.
      const allowedLaunch={agentType:launch.agentType,workspaceId:launch.workspaceId,initialMessage:launch.initialMessage,
        permissionProfile:launch.permissionProfile || 'manual',...(launch.provider ? {provider:launch.provider} : {}),...(launch.model ? {model:launch.model} : {})};
      if (!['manual','guarded','unrestricted'].includes(allowedLaunch.permissionProfile)) throw fail('DEVICE_TOOL_INVALID','Model-created tasks support manual, guarded, or unrestricted permissions; select an AI approval template in the app for AI review');
      const task=normalizeScheduledTask({id:rawTask.id || `st_${randomUUID()}`,name:rawTask.name,enabled:rawTask.enabled,
        ...(rawTask.archiveOutputToDrive === true ? {archiveOutputToDrive:true} : {}),
        schedule:rawTask.schedule,launch:allowedLaunch});
      const existing=this.scheduled.store.get(task.id);
      const baseRevision=input.baseRevision ?? null;
      if (existing ? baseRevision !== existing.revision : baseRevision != null && baseRevision !== 0) throw fail('SCHEDULED_TASK_CONFLICT','Scheduled task changed');
      await this.approve(sessionId,operation,{task,baseRevision},signal); sameAccount(this.accountProvider,account);
      return this.scheduled.handle('save',{task,baseRevision});
    }
    if (operation === 'scheduled.delete' || operation === 'scheduled.run') {
      const id=string(input.id,'task id',64);
      const task=this.scheduled.store.get(id);
      if (!task) throw fail('SCHEDULED_TASK_NOT_FOUND','Scheduled task not found');
      const baseRevision=input.baseRevision ?? task.revision;
      if (baseRevision !== task.revision) throw fail('SCHEDULED_TASK_CONFLICT','Scheduled task changed');
      await this.approve(sessionId,operation,{task},signal); sameAccount(this.accountProvider,account);
      if (this.scheduled.store.get(id)?.revision !== baseRevision) throw fail('SCHEDULED_TASK_CONFLICT','Scheduled task changed after approval');
      return this.scheduled.handle(operation === 'scheduled.run' ? 'run' : 'delete',{id,baseRevision});
    }
    if (operation === 'remote.list') {
      await this.approve(sessionId,operation,{},signal); sameAccount(this.accountProvider,account);
      return {targets:this.remote.store.list()};
    }
    if (operation === 'remote.open') {
      const id=string(input.id,'target id');
      const target=publicTarget(this.remote.store.get(id,account));
      await this.approve(sessionId,operation,{target},signal); sameAccount(this.accountProvider,account);
      const opened = await this.remote.manager.open(sessionId,id,{expectedRevision:target.revision});
      if (signal?.aborted) {
        await this.remote.manager.close(sessionId,opened.handle).catch(() => {});
        checkSignal(signal);
      }
      return opened;
    }
    if (['remote.exec','remote.chdir','remote.close','remote.job_read','remote.job_kill'].includes(operation)) {
      const handle=string(input.handle,'handle',191);
      const info=await this.remote.manager.sessionInfo(sessionId,handle);
      if (info.outcomeUnknown && operation !== 'remote.close') throw fail('REMOTE_ENV_SESSION_UNCERTAIN','A previous command may still be running. Inspect the host independently before closing this session and opening another.');
      sameAccount(this.accountProvider,account);
      const target=publicTarget(this.remote.store.get(info.targetId,account));
      if (target.revision !== info.revision) throw fail('REMOTE_ENV_CONFLICT','Remote target changed');
      const context={target,handle,cwd:info.cwd,...(info.outcomeUnknown ? {outcomeUnknown:true} : {})};
      let command, cwd, path, timeoutMs, maxOutputBytes, jobId, fromByte, runInBackground = false;
      if (operation === 'remote.exec') {
        command=string(input.command,'command',8192);
        if (Buffer.byteLength(command) > 8192) throw fail('DEVICE_TOOL_INVALID','Command is too large');
        cwd=input.cwd == null ? info.cwd : string(input.cwd,'cwd',4096);
        if (!cwd.startsWith('/') || /[\r\n]/.test(cwd)) throw fail('DEVICE_TOOL_INVALID','cwd must be an absolute path');
        timeoutMs=input.timeoutMs ?? 60_000; maxOutputBytes=input.maxOutputBytes ?? 131_072;
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000 || !Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 1_048_576) throw fail('DEVICE_TOOL_INVALID','Invalid execution limit');
        runInBackground=input.runInBackground === true;
        Object.assign(context,{command,cwd,timeoutMs,maxOutputBytes,runInBackground});
      }
      if (operation === 'remote.chdir') {
        path=string(input.path,'path',4096);
        if (!path.startsWith('/') || /[\r\n]/.test(path)) throw fail('DEVICE_TOOL_INVALID','path must be an absolute path');
        context.path=path;
      }
      if (operation === 'remote.job_read' || operation === 'remote.job_kill') {
        jobId=string(input.jobId,'job id',191);
        context.jobId=jobId;
        if (operation === 'remote.job_read') {
          fromByte=input.fromByte ?? 0;
          if (!Number.isInteger(fromByte) || fromByte < 0 || fromByte > 1_073_741_824) throw fail('DEVICE_TOOL_INVALID','fromByte must be a byte offset');
          context.fromByte=fromByte;
        }
      }
      await this.approve(sessionId,operation,context,signal); sameAccount(this.accountProvider,account);
      const current=await this.remote.manager.sessionInfo(sessionId,handle);
      if (current.revision !== info.revision || current.targetId !== info.targetId) throw fail('REMOTE_ENV_CONFLICT','Remote target changed after approval');
      if (current.outcomeUnknown && operation !== 'remote.close') throw fail('REMOTE_ENV_SESSION_UNCERTAIN','A previous command may still be running. Inspect the host independently before closing this session and opening another.');
      sameAccount(this.accountProvider,account);
      checkSignal(signal);
      if (operation === 'remote.exec') {
        if (runInBackground) return this.remote.manager.start(sessionId,handle,command,{cwd,maxOutputBytes});
        return this.remote.manager.run(sessionId,handle,command,{cwd,timeoutMs,maxOutputBytes,signal});
      }
      if (operation === 'remote.chdir') return this.remote.manager.chdir(sessionId,handle,path,{signal});
      if (operation === 'remote.job_read') return this.remote.manager.jobOutput(sessionId,handle,jobId,{fromByte});
      if (operation === 'remote.job_kill') return this.remote.manager.killJob(sessionId,handle,jobId);
      return this.remote.manager.close(sessionId,handle);
    }
    if (operation.startsWith('drive.')) {
      if (!this.drive) throw fail('DEVICE_TOOL_UNAVAILABLE', 'Cloud Drive client is unavailable');
      if (operation === 'drive.list') {
        const folderId = input.folderId == null ? null : string(input.folderId, 'folder id', 64);
        const view = input.view == null ? 'all' : string(input.view, 'view', 32);
        if (!['all', 'recent', 'auto_output', 'expiring'].includes(view)) {
          throw fail('DEVICE_TOOL_INVALID', 'view must be one of all, recent, auto_output, expiring');
        }
        const limit = input.limit == null ? 50 : Number(input.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw fail('DEVICE_TOOL_INVALID', 'limit must be an integer between 1 and 200');
        }
        await this.approve(sessionId, operation, { ...(folderId ? { folderId } : {}), view, limit }, signal);
        sameAccount(this.accountProvider, account);
        return this.drive.listNodes({ folderId, view, limit });
      }
      if (operation === 'drive.search') {
        const query = string(input.query, 'query', 120);
        const limit = input.limit == null ? 50 : Number(input.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw fail('DEVICE_TOOL_INVALID', 'limit must be an integer between 1 and 100');
        }
        await this.approve(sessionId, operation, { query, limit }, signal);
        sameAccount(this.accountProvider, account);
        return this.drive.listNodes({ q: query, limit });
      }
      if (operation === 'drive.read') {
        const fileId = string(input.fileId, 'file id', 64);
        const maxBytes = input.maxBytes == null ? 65536 : Number(input.maxBytes);
        if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 262144) {
          throw fail('DEVICE_TOOL_INVALID', 'maxBytes must be an integer between 1024 and 262144');
        }
        await this.approve(sessionId, operation, { fileId, maxBytes }, signal);
        sameAccount(this.accountProvider, account);
        return this.drive.readFilePreview({ fileId, maxBytes, signal });
      }
      if (operation === 'drive.upload') {
        const localPath = string(input.localPath, 'localPath', 4096);
        const baseDir = this.registry.sessionFacts(sessionId)?.cwd || null;
        const absPath = baseDir ? resolve(String(baseDir), localPath) : resolve(localPath);
        if (isSensitiveDrivePath(localPath) || isSensitiveDrivePath(absPath)) {
          throw fail('DRIVE_SENSITIVE_PATH_BLOCKED', 'Refusing to upload sensitive credential or secret file to Cloud Drive');
        }
        const real = await realpath(absPath).catch(() => null);
        if (real && isSensitiveDrivePath(real)) {
          throw fail('DRIVE_SENSITIVE_PATH_BLOCKED', 'Refusing to upload sensitive credential or secret file to Cloud Drive');
        }
        const folderId = input.folderId == null ? null : string(input.folderId, 'folder id', 64);
        const name = input.name == null ? null : string(input.name, 'name', 255);
        const retentionPolicy = input.retentionPolicy == null ? 'temp_30d' : string(input.retentionPolicy, 'retentionPolicy', 32);
        if (!['temp_30d', 'temp_90d', 'permanent'].includes(retentionPolicy)) {
          throw fail('DEVICE_TOOL_INVALID', 'retentionPolicy must be temp_30d, temp_90d, or permanent');
        }
        const replaceFileId = input.replaceFileId == null ? null : string(input.replaceFileId, 'replaceFileId', 64);
        if (folderId && replaceFileId) {
          throw fail('DEVICE_TOOL_INVALID', 'folderId cannot be combined with replaceFileId');
        }
        await this.approve(
          sessionId,
          operation,
          {
            localPath,
            resolvedPath: real || absPath,
            ...(folderId ? { folderId } : {}),
            ...(name ? { name } : {}),
            ...(replaceFileId ? { replaceFileId } : {}),
            retentionPolicy,
          },
          signal,
        );
        sameAccount(this.accountProvider, account);
        return this.drive.uploadFile({ localPath, baseDir, folderId, name, retentionPolicy, replaceFileId, signal });
      }
      if (operation === 'drive.download') {
        const fileId = string(input.fileId, 'file id', 64);
        const targetPath = string(input.targetPath, 'targetPath', 4096);
        if (isSensitiveDrivePath(targetPath)) {
          throw fail('DRIVE_SENSITIVE_PATH_BLOCKED', 'Refusing to overwrite sensitive credential or secret path');
        }
        const baseDir = this.registry.sessionFacts(sessionId)?.cwd || null;
        await this.approve(sessionId, operation, { fileId, targetPath }, signal);
        sameAccount(this.accountProvider, account);
        return this.drive.downloadFile({ fileId, targetPath, baseDir, signal });
      }
      if (operation === 'drive.mkdir') {
        const name = string(input.name, 'name', 191);
        const parentId = input.parentId == null ? null : string(input.parentId, 'parentId', 64);
        await this.approve(sessionId, operation, { name, ...(parentId ? { parentId } : {}) }, signal);
        sameAccount(this.accountProvider, account);
        return this.drive.createFolder({ name, parentId });
      }
      if (operation === 'drive.delete') {
        const fileId = string(input.fileId, 'file id', 64);
        await this.approve(sessionId, operation, { fileId }, signal);
        sameAccount(this.accountProvider, account);
        return this.drive.deleteFile({ fileId });
      }
    }
    throw fail('DEVICE_TOOL_INVALID','Unknown device tool operation');
  }
  close() { this.unsubscribe?.(); }
}
