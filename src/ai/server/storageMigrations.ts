import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentGraphReferences, Artifact, ChatMessage, MemorySnapshot, Note, Session, Task, ToolCallRecord, Workspace, WorkspaceEvent } from '../domain';
import { makeVersionKey } from '../sources';
import { ColdSourceStore, installColdTables } from './coldStore';

export const CURRENT_SCHEMA_VERSION = 4;
const V4_REPAIR_VERSION = 10;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const shaPattern = /^[0-9a-f]{64}$/;

interface MigrationProvenance {
  sessions: Session[];
  sessionByWorkspace: Map<string, Session>;
  sessionById: Map<string, Session>;
  normalUsedArtifactIds: Set<string>;
  explicitDeliveryArtifactsByWorkspace: Map<string, Set<string>>;
  noteCitedArtifactsByWorkspace: Map<string, Set<string>>;
  uploadedInNormalWorkspaceIds: Set<string>;
  uploadedInTemporaryWorkspaceIds: Set<string>;
  promotedSourceIds: Set<string>;
}

function analyzeArtifactProvenance(db: DatabaseSync): MigrationProvenance {
  const readKind = <T>(kind: string): T[] =>
    db.prepare('SELECT body FROM records WHERE kind=?').all(kind).map(r => JSON.parse(String(r.body)) as T);
  const sessions = readKind<Session>('sessions');
  const sessionByWorkspace = new Map(sessions.map(s => [s.workspaceId, s]));
  const sessionById = new Map(sessions.map(s => [s.id, s]));
  const normalWorkspaceIds = new Set(sessions.filter(s => s.mode !== 'temporary').map(s => s.workspaceId));
  const normalSessionIds = new Set(sessions.filter(s => s.mode !== 'temporary').map(s => s.id));
  const normalUsedArtifactIds = new Set<string>();

  const normalTaskIds = new Set<string>();
  for (const task of readKind<Task>('tasks')) {
    if (!normalWorkspaceIds.has(task.workspaceId)) continue;
    normalTaskIds.add(task.id);
    for (const aid of task.inputBindings?.artifactIds ?? []) normalUsedArtifactIds.add(aid);
  }
  for (const msg of readKind<ChatMessage>('messages')) {
    if (!normalWorkspaceIds.has(msg.workspaceId)) continue;
    for (const att of msg.attachments ?? []) if (att.kind === 'artifact') normalUsedArtifactIds.add(att.id);
    for (const src of msg.sourceRefs ?? []) if (src.kind === 'artifact') normalUsedArtifactIds.add(src.id);
  }
  for (const call of readKind<ToolCallRecord>('toolCalls')) {
    if (!normalTaskIds.has(call.taskId)) continue;
    for (const aid of call.attachmentRead?.artifactIds ?? []) normalUsedArtifactIds.add(aid);
    for (const src of call.resultSources ?? []) if (src.kind === 'artifact') normalUsedArtifactIds.add(src.id);
    for (const img of call.resultImages ?? []) normalUsedArtifactIds.add(img.artifactId);
  }
  for (const snap of readKind<MemorySnapshot>('snapshots')) {
    if (!normalSessionIds.has(snap.sourceSessionId)) continue;
    for (const a of snap.artifacts ?? []) if (!a.temporary) normalUsedArtifactIds.add(a.id);
    for (const m of snap.messages ?? []) {
      for (const att of m.attachments ?? []) if (att.kind === 'artifact') normalUsedArtifactIds.add(att.id);
    }
  }

  const explicitDeliveryArtifactsByWorkspace = new Map<string, Set<string>>();
  const noteCitedArtifactsByWorkspace = new Map<string, Set<string>>();
  const collectFromNote = (note: Note, target: Set<string>) => {
    for (const ref of note.sourceRefs ?? []) {
      if (ref.kind === 'artifact') target.add(ref.id);
    }
    if (note.id.startsWith('note:delivery-source:')) {
      try {
        const parsed = JSON.parse(note.text) as { attachments?: Array<{ kind?: string; id?: string }> };
        if (Array.isArray(parsed?.attachments)) {
          for (const att of parsed.attachments) {
            if (att?.kind === 'artifact' && typeof att.id === 'string') target.add(att.id);
          }
        }
      } catch { /* Non-JSON archive text. */ }
    }
  };
  for (const ws of readKind<Workspace>('workspaces')) {
    const cited = new Set<string>();
    const delivered = new Set<string>();
    const allNotes = [...(ws.workNotes ?? []), ...(ws.archivedWorkNotes ?? []), ...(ws.noteVersions ?? []), ...(ws.pinnedNotes ?? [])];
    // Traverse delivery provenance strictly by `(note.id, note.version)` so citing note v1 never
    // pulls in unrelated normal artifacts added later in note v2!
    const noteKey = (n: Pick<Note, 'id' | 'version'>) => `${n.id}:${n.version}`;
    const visitedDeliveryNotes = new Set<string>();
    const queue: Note[] = [];
    for (const n of allNotes) {
      collectFromNote(n, cited);
      if (n.id.startsWith('note:delivery-source:')) {
        const k = noteKey(n);
        if (!visitedDeliveryNotes.has(k)) {
          visitedDeliveryNotes.add(k);
          queue.push(n);
        }
      }
    }
    while (queue.length) {
      const current = queue.pop()!;
      collectFromNote(current, delivered);
      for (const ref of current.sourceRefs ?? []) {
        if (ref.kind !== 'note') continue;
        const matches = typeof ref.version === 'number'
          ? allNotes.filter(x => x.id === ref.id && x.version === ref.version)
          : allNotes.filter(x => x.id === ref.id);
        for (const targetNote of matches) {
          const k = noteKey(targetNote);
          if (visitedDeliveryNotes.has(k)) continue;
          visitedDeliveryNotes.add(k);
          queue.push(targetNote);
        }
      }
    }
    if (cited.size) noteCitedArtifactsByWorkspace.set(ws.id, cited);
    if (delivered.size) explicitDeliveryArtifactsByWorkspace.set(ws.id, delivered);
  }

  const uploadedInNormalWorkspaceIds = new Set<string>();
  const uploadedInTemporaryWorkspaceIds = new Set<string>();
  const promotedSourceIds = new Set<string>();
  for (const ev of readKind<WorkspaceEvent>('events')) {
    if (ev.type === 'source.promoted' && typeof ev.payload?.sourceId === 'string') {
      promotedSourceIds.add(ev.payload.sourceId);
    }
    if (['artifact.stored', 'artifact.completed', 'artifact.uploaded', 'artifact.ready', 'artifact.failed'].includes(ev.type)) {
      const aid = typeof ev.payload?.artifactId === 'string'
        ? ev.payload.artifactId
        : typeof ev.payload?.sourceId === 'string' ? ev.payload.sourceId : undefined;
      if (!aid || ev.payload?.retry === true) continue;
      if (ev.payload?.temporary === true || !normalWorkspaceIds.has(ev.workspaceId)) {
        uploadedInTemporaryWorkspaceIds.add(aid);
      } else {
        uploadedInNormalWorkspaceIds.add(aid);
      }
    }
  }
  return {
    sessions,
    sessionByWorkspace,
    sessionById,
    normalUsedArtifactIds,
    explicitDeliveryArtifactsByWorkspace,
    noteCitedArtifactsByWorkspace,
    uploadedInNormalWorkspaceIds,
    uploadedInTemporaryWorkspaceIds,
    promotedSourceIds,
  };
}

function classifyMigratedArtifact(
  artifact: Artifact,
  provenance: MigrationProvenance,
  { forceReclassifyV3 = false, inferDeliveryFromNotes = true } = {},
): {
  canvasId: string;
  temporary: boolean;
  deliveryRetained: boolean;
} {
  const ownerSession = provenance.sessionByWorkspace.get(artifact.workspaceId);
  const canvasId = artifact.canvasId ?? ownerSession?.canvasId ?? `orphan:${artifact.workspaceId}`;
  const hasExplicitDelivery = Boolean(provenance.explicitDeliveryArtifactsByWorkspace.get(artifact.workspaceId)?.has(artifact.id));
  const uploadedNormally = provenance.uploadedInNormalWorkspaceIds.has(artifact.id);
  const uploadedTemporarily = provenance.uploadedInTemporaryWorkspaceIds.has(artifact.id);
  const citedInNotes = Boolean(provenance.noteCitedArtifactsByWorkspace.get(artifact.workspaceId)?.has(artifact.id));
  const wasPromoted = provenance.promotedSourceIds.has(artifact.id);
  // 1. Explicit `note:delivery-source:*` provenance OR an upload event from a temporary workspace ALWAYS
  //    preserves privacy unless an explicit `source.promoted` event exists — even if the recipient later
  //    referenced the artifact in ordinary messages!
  // 2. Normal-workspace upload events (without delivery/temp origin) stay shared even if cited only in workNotes.
  // 3. In v3, closing a temporary session removed the temporary workspace's upload events, so a directly
  //    delivered artifact cited in the receiving notebook's notes has NO normal upload event (`!uploadedNormally
  //    && citedInNotes`); subsequent recipient message usage never constitutes promotion to shared canvas library.
  const hasStrongDeliveryEvidence = hasExplicitDelivery || uploadedTemporarily;
  const inferredDelivery = inferDeliveryFromNotes && !uploadedNormally && citedInNotes;
  const deliveryRetained = !wasPromoted && ownerSession?.mode !== 'temporary' && (hasStrongDeliveryEvidence || inferredDelivery);
  const temporary = forceReclassifyV3
    ? Boolean(ownerSession?.mode === 'temporary' || deliveryRetained || artifact.temporary)
    : Boolean(artifact.temporary ?? (ownerSession?.mode === 'temporary' || deliveryRetained));
  return { canvasId, temporary, deliveryRetained };
}

function addCanonicalArtifactHolds(
  cold: ColdSourceStore,
  artifact: Pick<Artifact, 'id' | 'workspaceId' | 'hash' | 'status'>,
  versionKey: string,
  temporary: boolean,
  deliveryRetained: boolean,
): void {
  if (artifact.status === 'deleted') return;
  if (deliveryRetained) {
    cold.addHold('note_delivery', artifact.workspaceId, 'version', versionKey);
    cold.addHold('note_delivery', artifact.workspaceId, 'object', artifact.hash);
  } else if (temporary) {
    cold.addHold('workspace', artifact.workspaceId, 'version', versionKey);
    cold.addHold('workspace', artifact.workspaceId, 'object', artifact.hash);
  } else {
    cold.addHold('canvas_source', artifact.id, 'version', versionKey);
    cold.addHold('canvas_source', artifact.id, 'object', artifact.hash);
  }
}

/**
 * Backfill exact `versionKey` stamps and durable `task_binding` / `snapshot` holds for legacy v3
 * messages, tasks, and snapshots while strictly preserving:
 * - existing v4 explicit `versionKey` bindings (never adding extra `g1` holds to v4 `g2`-bound tasks),
 * - provable original-generation provenance (never forging `g2` onto a v3 message whose `g1` was lost),
 * - private temporary isolation (stripping unauthorized private copies, `sourceRefs`, and `snapshot` holds
 *   from child snapshots whose receiving workspace does not own the private artifact).
 */
function backfillTaskAndSnapshotBindings(
  db: DatabaseSync,
  cold: ColdSourceStore,
  options: {
    fromV3Migration: boolean;
    migratedAt?: string;
    recordedMigratedVersions?: Record<string, { versionKey: string; hash: string; parseGeneration: number }>;
    privateArtifactOwnerById: Map<string, string>;
  },
): void {
  const { fromV3Migration, migratedAt, recordedMigratedVersions, privateArtifactOwnerById } = options;

  // Build map of PROVABLY original v3 versions (`g0`/`g1` still intact in `source_versions`, or exact
  // `recordedMigratedVersions` from migration). Never treat `g2+` as a substitute for a vanished `g1`!
  const originalV3VersionByArtVer = new Map<string, { versionKey: string; hash: string; parseGeneration: number }>();
  if (recordedMigratedVersions) {
    for (const [artKey, info] of Object.entries(recordedMigratedVersions)) {
      const live = cold.getSourceVersion(info.versionKey);
      if (live && live.status !== 'deleted') {
        originalV3VersionByArtVer.set(artKey, {
          versionKey: live.versionKey,
          hash: live.sourceHash,
          parseGeneration: live.parseGeneration,
        });
      }
    }
  }
  const svRows = db.prepare(`
    SELECT source_id, version, parse_generation, version_key, source_hash, status
    FROM source_versions
    WHERE status != 'deleted' AND parse_generation <= 1
    ORDER BY parse_generation ASC
  `).all();
  for (const row of svRows) {
    const key = `${String(row.source_id)}:${Number(row.version)}`;
    if (!originalV3VersionByArtVer.has(key)) {
      originalV3VersionByArtVer.set(key, {
        versionKey: String(row.version_key),
        hash: String(row.source_hash),
        parseGeneration: Number(row.parse_generation ?? 0),
      });
    }
  }

  const putRecord = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body');
  const explicitAttachmentByTaskArt = new Map<string, Set<string>>();
  const legacyTaskArtKeys = new Map<string, Set<string>>();
  const addExplicitAttachment = (taskId: string, artKey: string, vk: string) => {
    const k = `${taskId}|${artKey}`;
    let set = explicitAttachmentByTaskArt.get(k);
    if (!set) { set = new Set(); explicitAttachmentByTaskArt.set(k, set); }
    set.add(vk);
  };
  const addLegacyTaskArt = (taskId: string, artKey: string) => {
    let set = legacyTaskArtKeys.get(taskId);
    if (!set) { set = new Set(); legacyTaskArtKeys.set(taskId, set); }
    set.add(artKey);
  };

  // 1. Inspect messages:
  //    - Only user `attachments` represent whole-version `task_binding` holds (assistant ranged `sourceRefs`
  //      must NEVER upgrade a fragment citation into a whole-version `task_binding` authorization!).
  //    - Backfill missing `versionKey` ONLY onto pre-v4 / legacy messages whose original `g0/g1` is provably intact.
  const messageRows = db.prepare("SELECT id, body FROM records WHERE kind='messages'").all();
  for (const entry of messageRows) {
    const msg = JSON.parse(String(entry.body)) as ChatMessage;
    const isLegacyMsg = fromV3Migration || !migratedAt || msg.createdAt <= migratedAt;
    let dirty = false;
    for (const att of msg.attachments ?? []) {
      if (att.kind !== 'artifact') continue;
      const artKey = `${att.id}:${att.version}`;
      if (att.versionKey) {
        addExplicitAttachment(msg.taskId, artKey, att.versionKey);
      } else if (isLegacyMsg) {
        const info = originalV3VersionByArtVer.get(artKey);
        if (info) {
          att.versionKey = info.versionKey;
          dirty = true;
          addLegacyTaskArt(msg.taskId, artKey);
        }
      }
    }
    for (const ref of msg.sourceRefs ?? []) {
      if (ref.kind !== 'artifact') continue;
      const artKey = `${ref.id}:${ref.version}`;
      if (!ref.versionKey && isLegacyMsg) {
        const info = originalV3VersionByArtVer.get(artKey);
        if (info) {
          ref.versionKey = info.versionKey;
          dirty = true;
        }
      }
    }
    if (dirty) putRecord.run('messages', msg.id, JSON.stringify(msg));
  }

  // 2. Backfill & reconcile `task_binding` holds:
  //    - If a task carries explicit attachment `versionKey`(s) for `(aid, ver)`, hold ONLY those generations
  //      and revoke any stray same-`(aid, ver)` `task_binding` hold previously added by an older repair!
  //    - Otherwise, ONLY for legacy v3 tasks whose original `g0/g1` still exists, add `task_binding` on `g0/g1`.
  const taskRows = db.prepare("SELECT body FROM records WHERE kind='tasks'").all();
  for (const entry of taskRows) {
    const task = JSON.parse(String(entry.body)) as Task;
    const isLegacyTask = fromV3Migration || !migratedAt || task.createdAt <= migratedAt;
    const candidateKeys = new Set<string>(legacyTaskArtKeys.get(task.id) ?? []);
    for (const aid of task.inputBindings?.artifactIds ?? []) {
      const ver = task.inputBindings?.artifactVersions?.[aid] ?? 1;
      candidateKeys.add(`${aid}:${ver}`);
    }
    for (const artKey of candidateKeys) {
      const explicitVks = explicitAttachmentByTaskArt.get(`${task.id}|${artKey}`);
      if (explicitVks?.size) {
        const [aid, verStr] = artKey.split(':');
        const targetVer = Number(verStr);
        const existingHolds = db.prepare(
          "SELECT target_key FROM ref_holds WHERE holder_kind='task_binding' AND holder_id=? AND target_kind='version'",
        ).all(task.id).map(r => String(r.target_key));
        for (const heldVk of existingHolds) {
          const sv = cold.getSourceVersion(heldVk);
          if (sv && sv.sourceId === aid && sv.version === targetVer && !explicitVks.has(heldVk)) {
            cold.removeHold('task_binding', task.id, 'version', heldVk);
          }
        }
        for (const vk of explicitVks) {
          const live = cold.getSourceVersion(vk);
          if (!live || live.status === 'deleted') continue;
          try {
            cold.addHold('task_binding', task.id, 'version', live.versionKey);
            if (live.sourceHash) cold.addHold('task_binding', task.id, 'object', live.sourceHash);
          } catch { /* Best-effort backfill hold. */ }
        }
        continue;
      }
      if (!isLegacyTask) continue;
      const info = originalV3VersionByArtVer.get(artKey);
      if (!info) continue;
      try {
        cold.addHold('task_binding', task.id, 'version', info.versionKey);
        if (info.hash) cold.addHold('task_binding', task.id, 'object', info.hash);
      } catch { /* Best-effort backfill hold. */ }
    }
  }

  // 3. Reconcile snapshots:
  //    - Strip unauthorized private temporary artifacts, their `sourceRefs`, message refs, `snapshot` holds,
  //      AND redact direct + transitive tainted `toolCalls` reading those private artifacts!
  //    - Reconstruct any authorized non-private snapshot artifacts missing from `snap.artifacts` (e.g. if an
  //      earlier unpatched repair stripped a normal file whose `snap.messages` still carry its exact attachment).
  //    - ONLY clear inline `art.chunks` AFTER verifying the exact same `versionKey`'s chunks live in cold SQLite!
  const snapshotOwnerWorkspaceById = new Map<string, string>();
  for (const wsRow of db.prepare("SELECT body FROM records WHERE kind='workspaces'").all()) {
    const ws = JSON.parse(String(wsRow.body)) as Workspace;
    for (const sid of ws.snapshotIds ?? []) snapshotOwnerWorkspaceById.set(sid, ws.id);
  }
  const liveToolCalls = db.prepare("SELECT body FROM records WHERE kind='toolCalls'").all()
    .map(r => JSON.parse(String(r.body)) as ToolCallRecord);
  const snapRows = db.prepare("SELECT id, body FROM records WHERE kind='snapshots'").all();
  const parsedSnapshots = snapRows.map(entry => JSON.parse(String(entry.body)) as MemorySnapshot);
  const allTaintCalls = [
    ...liveToolCalls,
    ...parsedSnapshots.flatMap(s => s.toolCalls ?? []),
    ...parsedSnapshots.flatMap(s => (s.presentationParts ?? []).flatMap(p => (p.events ?? []).flatMap(e => e.calls ?? []))),
  ];
  const coldSourceMetaById = new Map(cold.listCanvasSources(undefined, true).map(s => [s.id, s]));

  for (const snap of parsedSnapshots) {
    if (snap.revoked) continue;
    const recipientWsId = snapshotOwnerWorkspaceById.get(snap.id);
    const isLegacySnap = fromV3Migration || !migratedAt || snap.createdAt <= migratedAt;
    let dirty = false;

    const unauthorizedPrivateIds = new Set<string>();
    for (const [artId, ownerWsId] of privateArtifactOwnerById) {
      if (!recipientWsId || ownerWsId !== recipientWsId) unauthorizedPrivateIds.add(artId);
    }

    // Strip unauthorized private copies, message refs, top-level sourceRefs, snapshot holds, & redact tainted toolCalls!
    if (unauthorizedPrivateIds.size) {
      if (snap.artifacts?.some(a => unauthorizedPrivateIds.has(a.id))) {
        const removed = snap.artifacts.filter(a => unauthorizedPrivateIds.has(a.id));
        snap.artifacts = snap.artifacts.filter(a => !unauthorizedPrivateIds.has(a.id));
        dirty = true;
        const remainingHashes = new Set((snap.artifacts ?? []).map(a => a.hash).filter(Boolean));
        for (const rem of removed) {
          const vks = new Set<string>([
            ...(rem.versionKey ? [rem.versionKey] : []),
            ...cold.listSourceVersionKeysForSource(rem.id),
          ]);
          for (const vk of vks) cold.removeHold('snapshot', snap.id, 'version', vk);
          if (rem.hash && !remainingHashes.has(rem.hash)) cold.removeHold('snapshot', snap.id, 'object', rem.hash);
        }
      }
      if (snap.sourceRefs?.some(r => r.kind === 'artifact' && unauthorizedPrivateIds.has(r.id))) {
        snap.sourceRefs = snap.sourceRefs.filter(r => !(r.kind === 'artifact' && unauthorizedPrivateIds.has(r.id)));
        dirty = true;
      }
      for (const msg of snap.messages ?? []) {
        if (msg.attachments?.some(a => a.kind === 'artifact' && unauthorizedPrivateIds.has(a.id))) {
          msg.attachments = msg.attachments.filter(a => !(a.kind === 'artifact' && unauthorizedPrivateIds.has(a.id)));
          dirty = true;
        }
        if (msg.sourceRefs?.some(r => r.kind === 'artifact' && unauthorizedPrivateIds.has(r.id))) {
          msg.sourceRefs = msg.sourceRefs.filter(r => !(r.kind === 'artifact' && unauthorizedPrivateIds.has(r.id)));
          dirty = true;
        }
      }
      if (snap.toolCalls?.length || snap.presentationParts?.length) {
        const taintedCallIds = new Set<string>();
        const directTouchesPrivate = (c: ToolCallRecord): boolean => {
          if (c.result?.includes('"privateTemporaryOmitted":true')) return true;
          for (const aid of c.attachmentRead?.artifactIds ?? []) if (unauthorizedPrivateIds.has(aid)) return true;
          for (const entry of c.attachmentProtection?.entries ?? []) if (entry.artifactId && unauthorizedPrivateIds.has(entry.artifactId)) return true;
          for (const s of c.resultSources ?? []) if (s.kind === 'artifact' && unauthorizedPrivateIds.has(s.id)) return true;
          for (const img of c.resultImages ?? []) if (unauthorizedPrivateIds.has(img.artifactId)) return true;
          for (const aid of unauthorizedPrivateIds) {
            if (c.arguments?.includes(aid) || c.result?.includes(aid)) return true;
          }
          return false;
        };
        for (const c of allTaintCalls) if (directTouchesPrivate(c)) taintedCallIds.add(c.id);
        if (taintedCallIds.size) {
          let grew = true;
          while (grew) {
            grew = false;
            for (const c of allTaintCalls) {
              if (taintedCallIds.has(c.id)) continue;
              for (const tid of taintedCallIds) {
                if (c.arguments?.includes(tid) || c.result?.includes(tid)) {
                  taintedCallIds.add(c.id);
                  grew = true;
                  break;
                }
              }
            }
          }
          const redactEmbedded = (c: ToolCallRecord) => {
            if (!taintedCallIds.has(c.id)) return;
            if (c.result === JSON.stringify({ status: 'omitted', bodyOmitted: true, privateTemporaryOmitted: true })
              && c.arguments === '{}' && !c.attachmentProtection) return;
            c.arguments = '{}';
            c.result = JSON.stringify({ status: 'omitted', bodyOmitted: true, privateTemporaryOmitted: true });
            delete c.resultImages;
            c.resultSources = [];
            delete c.attachmentRead;
            delete c.attachmentProtection;
            dirty = true;
          };
          for (const c of snap.toolCalls ?? []) redactEmbedded(c);
          for (const part of snap.presentationParts ?? []) {
            for (const ev of part.events ?? []) {
              for (const embedded of ev.calls ?? []) redactEmbedded(embedded);
            }
          }
        }
      }
    }

    // Reconstruct any missing authorized non-private snapshot artifact referenced by `snap.messages[].attachments`
    // (recovers normal artifacts if an earlier unpatched repair pass mistakenly stripped them).
    for (const msg of snap.messages ?? []) {
      for (const att of msg.attachments ?? []) {
        if (att.kind !== 'artifact' || unauthorizedPrivateIds.has(att.id)) continue;
        const resolvedVk = att.versionKey ?? (isLegacySnap ? originalV3VersionByArtVer.get(`${att.id}:${att.version}`)?.versionKey : undefined);
        if (!resolvedVk) continue;
        if (!att.versionKey && isLegacySnap) { att.versionKey = resolvedVk; dirty = true; }
        const alreadyPresent = (snap.artifacts ?? []).some(a => a.id === att.id && a.version === att.version && (!a.versionKey || a.versionKey === resolvedVk));
        if (!alreadyPresent) {
          const ver = cold.getSourceVersion(resolvedVk);
          const cs = coldSourceMetaById.get(att.id);
          if (ver && ver.status !== 'deleted' && !cs?.temporary) {
            (snap.artifacts ??= []).push({
              id: ver.sourceId, workspaceId: cs?.workspaceId ?? recipientWsId ?? '', canvasId: ver.canvasId,
              sourceId: ver.sourceId, version: ver.version, parseGeneration: ver.parseGeneration, versionKey: ver.versionKey,
              folderPath: cs?.folderPath ?? '/', name: ver.name, mimeType: ver.mimeType, size: ver.size,
              hash: ver.sourceHash, status: ver.status, ingestPhase: ver.ingestPhase, capabilities: ver.capabilities,
              brief: ver.brief, lifecycle: cs?.lifecycle ?? 'active', visualState: ver.visualState,
              width: ver.width, height: ver.height, firstFrameOnly: ver.firstFrameOnly, pages: ver.pages,
              ocrPages: ver.ocrPages, failedPages: ver.failedPages, error: ver.error,
              chunkCount: cold.getChunks(ver.versionKey).length, chunks: [], createdAt: ver.createdAt,
            });
            if (!(snap.sourceRefs ?? []).some(r => r.kind === 'artifact' && r.id === att.id && r.version === att.version && (!r.versionKey || r.versionKey === resolvedVk))) {
              (snap.sourceRefs ??= []).push({ kind: 'artifact', id: att.id, version: att.version, versionKey: resolvedVk });
            }
            dirty = true;
          }
        }
      }
      for (const ref of msg.sourceRefs ?? []) {
        if (ref.kind !== 'artifact' || ref.versionKey || unauthorizedPrivateIds.has(ref.id) || !isLegacySnap) continue;
        const info = originalV3VersionByArtVer.get(`${ref.id}:${ref.version}`);
        if (info) { ref.versionKey = info.versionKey; dirty = true; }
      }
    }

    for (const art of snap.artifacts ?? []) {
      if (!art.versionKey && isLegacySnap) {
        const info = originalV3VersionByArtVer.get(`${art.id}:${art.version}`);
        if (info) {
          art.versionKey = info.versionKey;
          art.parseGeneration = info.parseGeneration;
          dirty = true;
        }
      }
      // If a parent deleted the artifact in v3 AFTER creating this child snapshot, the live `source_versions`
      // row may be marked `deleted` (or missing) even though this snapshot holds an authorized frozen copy!
      // Preserve `canvas_sources.lifecycle = 'deleted'` while storing a readable historical `source_versions`
      // record + chunks held strictly by this snapshot so child preview & citations work seamlessly.
      if (art.status !== 'deleted') {
        const existingColdSource = coldSourceMetaById.get(art.id);
        const existingLiveVer = art.versionKey ? cold.getSourceVersion(art.versionKey) : undefined;
        const deletedParentInCold = Boolean(
          (existingLiveVer && existingLiveVer.status === 'deleted')
          || (!existingLiveVer && existingColdSource?.lifecycle === 'deleted'),
        );
        if (deletedParentInCold && (art.chunks?.length || art.versionKey || art.hash)) {
          const gen = art.parseGeneration ?? (art.chunks?.length || art.status === 'ready' || art.visualState === 'available' ? 1 : 0);
          const vk = art.versionKey ?? makeVersionKey(art.id, art.version, gen);
          const canvasId = art.canvasId ?? existingColdSource?.canvasId ?? `orphan:${art.workspaceId}`;
          const fmt = art.format ?? ColdSourceStore.inferFormatFromMime(art.mimeType, art.name);
          const caps = art.capabilities ?? ColdSourceStore.capabilitiesForFormat(fmt, art.visualState);
          const brief = art.brief ?? ColdSourceStore.buildBrief(art, fmt);
          cold.upsertSourceVersion({
            versionKey: vk,
            sourceId: art.id,
            canvasId,
            version: art.version,
            parseGeneration: gen,
            sourceHash: art.hash,
            name: art.name,
            mimeType: art.mimeType,
            format: fmt,
            size: art.size,
            ingestPhase: art.status === 'ready' ? 'ready' : art.status === 'partial' ? 'partial' : 'failed',
            status: art.status,
            capabilities: caps,
            metrics: { ...(art.pages ? { pages: art.pages } : {}), chunks: art.chunks?.length ?? art.chunkCount ?? 0 },
            brief,
            visualState: art.visualState,
            width: art.width,
            height: art.height,
            firstFrameOnly: art.firstFrameOnly,
            pages: art.pages,
            ocrPages: art.ocrPages,
            failedPages: art.failedPages,
            error: art.error,
            createdAt: art.createdAt,
          });
          if (art.chunks?.length && cold.getChunks(vk).length === 0) {
            cold.saveChunks(vk, art.id, canvasId, art.chunks);
          }
          if (!art.versionKey) {
            art.versionKey = vk;
            art.parseGeneration = gen;
            dirty = true;
          }
        }
      }
      if (art.versionKey) {
        const live = cold.getSourceVersion(art.versionKey);
        if (live && live.status !== 'deleted') {
          try {
            cold.addHold('snapshot', snap.id, 'version', live.versionKey);
            if (live.sourceHash) cold.addHold('snapshot', snap.id, 'object', live.sourceHash);
          } catch { /* Best-effort snapshot hold. */ }
          // Strip inline `chunks` ONLY AFTER verifying the exact same generation's chunks are durably in cold SQLite!
          if (art.chunks?.length && cold.getChunks(art.versionKey).length > 0) {
            art.chunkCount = art.chunkCount ?? art.chunks.length;
            art.chunks = [];
            dirty = true;
          }
        }
      }
    }
    if (dirty) putRecord.run('snapshots', snap.id, JSON.stringify(snap));
  }
}

/**
 * Reserve/lift legacy v3 per-session `fN` file aliases onto each canvas table so v4 canvas-scoped
 * file numbering never collides with existing legacy `f1` aliases in `sessionReferences`.
 * ALL sessions (both normal and temporary) participate in conflict detection so a temporary session's
 * historical `f1` is never shadowed by lifting another session's `f1` onto the canvas table.
 * When removing a previously lifted conflicting canvas alias, preserve it in `table.history` so
 * existing v4 sessions without a local alias can still decode historical records referencing it.
 */
function reserveLegacyFileAliases(db: DatabaseSync, sessions: Session[], tempArtifactIds: Set<string>): boolean {
  const canvasMetaRow = db.prepare("SELECT body FROM metadata WHERE key='canvasGraphReferences'").get();
  const sessionMetaRow = db.prepare("SELECT body FROM metadata WHERE key='sessionReferences'").get();
  if (!sessionMetaRow) return false;
  const sessionRefs = JSON.parse(String(sessionMetaRow.body)) as Record<string, AgentGraphReferences>;
  const canvasRefs = canvasMetaRow
    ? JSON.parse(String(canvasMetaRow.body)) as Record<string, AgentGraphReferences>
    : {};
  const graphRow = db.prepare("SELECT body FROM metadata WHERE key='graph'").get();
  const knownCanvases = new Set<string>(
    graphRow ? ((JSON.parse(String(graphRow.body)) as { canvases?: Array<{ canvasId: string }> })?.canvases ?? []).map(c => c.canvasId) : [],
  );
  const lastSeqRow = db.prepare("SELECT body FROM metadata WHERE key='lastSeq'").get();
  const currentSeq = lastSeqRow ? Number(JSON.parse(String(lastSeqRow.body))) : 0;

  const byCanvas = new Map<string, Session[]>();
  for (const s of sessions) {
    const list = byCanvas.get(s.canvasId) ?? [];
    list.push(s);
    byCanvas.set(s.canvasId, list);
  }

  let changed = false;
  for (const [canvasId, canvasSessions] of byCanvas) {
    let maxF = 0;
    // Track ALL rawIds bound to each `fN` across ALL normal + temporary sessions on this canvas!
    const allByAlias = new Map<string, Set<string>>();
    const existingCanvasTable = Object.hasOwn(canvasRefs, canvasId) ? canvasRefs[canvasId] : undefined;
    if (existingCanvasTable) {
      for (const alias of Object.keys(existingCanvasTable.aliases ?? {})) {
        const m = /^f([1-9]\d*)$/.exec(alias);
        if (m) maxF = Math.max(maxF, Number(m[1]));
      }
      if (typeof existingCanvasTable.next?.f === 'number') {
        maxF = Math.max(maxF, existingCanvasTable.next.f - 1);
      }
    }
    const seenFamilies = new Set<string>();
    for (const s of canvasSessions) {
      const family = s.mode === 'temporary' ? s.id : (s.referenceFamilyId ?? s.id);
      if (seenFamilies.has(family) || !Object.hasOwn(sessionRefs, family)) continue;
      seenFamilies.add(family);
      const table = sessionRefs[family];
      for (const [alias, rawId] of Object.entries(table.aliases ?? {})) {
        const m = /^f([1-9]\d*)$/.exec(alias);
        if (!m) continue;
        maxF = Math.max(maxF, Number(m[1]));
        let set = allByAlias.get(alias);
        if (!set) { set = new Set(); allByAlias.set(alias, set); }
        set.add(rawId);
      }
    }
    if (maxF === 0) continue;
    if (!existingCanvasTable && !knownCanvases.has(canvasId)) continue;
    const table: AgentGraphReferences = existingCanvasTable ?? {
      version: 1,
      aliases: {},
      next: { n: 1, d: 1, e: 1, r: 1, f: 1, w: 1, s: 1, m: 1, t: 1, c: 1, p: 1, g: 1, o: 1, h: 1, k: 1 },
    };
    if (!existingCanvasTable) {
      canvasRefs[canvasId] = table;
      changed = true;
    }
    // If a previous buggy migration lifted a conflicting `fN` onto the canvas table while another
    // session (e.g. a temporary session) maps the SAME `fN` to a different artifact, remove it from
    // live `table.aliases` AND record it in `table.history` so 3rd v4 sessions without a local alias
    // can still decode historical records referencing that previously lifted canvas alias!
    const archivedCanvasAliases: Record<string, string> = {};
    for (const [alias, rawIds] of allByAlias) {
      if (rawIds.size <= 1) continue;
      if (Object.hasOwn(table.aliases, alias)) {
        const priorTarget = table.aliases[alias];
        archivedCanvasAliases[priorTarget] = alias;
        delete table.aliases[alias];
        changed = true;
      } else {
        // If an earlier repair deleted a previously lifted canvas alias without writing history,
        // backfill history ONLY when a single unambiguous non-temporary target exists in `allByAlias`.
        const alreadyArchived = (table.history ?? []).some(h => Object.values(h.aliases).includes(alias));
        if (!alreadyArchived) {
          const nonTemp = [...rawIds].filter(id => !tempArtifactIds.has(id));
          if (nonTemp.length === 1) {
            archivedCanvasAliases[nonTemp[0]] = alias;
            changed = true;
          }
        }
      }
    }
    if (Object.keys(archivedCanvasAliases).length) {
      (table.history ??= []).push({
        at: new Date().toISOString(),
        throughSequence: currentSeq,
        aliases: archivedCanvasAliases,
      });
    }
    const existingValues = new Set(Object.values(table.aliases));
    for (const [alias, rawIds] of allByAlias) {
      // Lift ONLY when every session on this canvas agrees on the exact same non-temporary artifact.
      if (rawIds.size !== 1) continue;
      const [rawId] = rawIds;
      if (tempArtifactIds.has(rawId)) continue;
      if (!Object.hasOwn(table.aliases, alias) && !existingValues.has(rawId)) {
        table.aliases[alias] = rawId;
        existingValues.add(rawId);
        changed = true;
      }
    }
    const desiredNextF = maxF + 1;
    if ((table.next.f ?? 1) < desiredNextF) {
      table.next.f = desiredNextF;
      changed = true;
    }
  }

  if (changed) {
    db.prepare("INSERT INTO metadata(key,body) VALUES('canvasGraphReferences',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
      .run(JSON.stringify(canvasRefs));
  }
  return changed;
}

/**
 * Idempotent v4 repair for databases previously migrated/operated before canonical holds,
 * delivery privacy, exact task/snapshot version bindings, deleted-source synchronization,
 * orphaned deleted-version purging, and legacy `fN` alias conflict protection were enforced.
 */
function repairExistingV4Database(db: DatabaseSync): boolean {
  const repairRow = db.prepare("SELECT body FROM metadata WHERE key='schemaMigrationV4Repair'").get();
  const repairVersion = repairRow ? Number((JSON.parse(String(repairRow.body)) as { version?: number })?.version ?? 0) : 0;
  const hasLegacyHolds = Boolean(db.prepare("SELECT 1 FROM ref_holds WHERE holder_kind IN ('source','version') LIMIT 1").get());
  if (repairVersion >= V4_REPAIR_VERSION && !hasLegacyHolds) return false;

  const migRow = db.prepare("SELECT body FROM metadata WHERE key='schemaMigrationV4'").get();
  const migMeta = migRow
    ? JSON.parse(String(migRow.body)) as {
      completedAt?: string;
      migratedVersions?: Record<string, { versionKey: string; hash: string; parseGeneration: number }>;
    }
    : undefined;
  const migratedFromV3 = Boolean(migMeta);
  db.exec('BEGIN IMMEDIATE');
  try {
    const cold = new ColdSourceStore(db);
    const provenance = analyzeArtifactProvenance(db);
    const activeWorkspaceIds = new Set(
      db.prepare("SELECT id FROM records WHERE kind='workspaces'").all().map(r => String(r.id)),
    );
    const artifactRows = db.prepare("SELECT id, body FROM records WHERE kind='artifacts'").all();
    const parsedArtifacts = artifactRows.map(entry => JSON.parse(String(entry.body)) as Artifact);

    const putRecord = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body');
    const tempArtifactIds = new Set<string>();
    const privateArtifactOwnerById = new Map<string, string>();
    const affectedVersionKeys = new Set<string>();
    const affectedHashes = new Set<string>();

    // Record all versions & objects referenced by legacy `'source'`/`'version'` holds BEFORE deleting them!
    if (hasLegacyHolds) {
      const legacyHoldRows = db.prepare("SELECT holder_kind, holder_id, target_kind, target_key FROM ref_holds WHERE holder_kind IN ('source','version')").all();
      for (const row of legacyHoldRows) {
        const tKind = String(row.target_kind);
        const tKey = String(row.target_key);
        if (tKind === 'version') {
          affectedVersionKeys.add(tKey);
          const sv = cold.getSourceVersion(tKey);
          if (sv?.sourceHash) affectedHashes.add(sv.sourceHash);
        } else if (tKind === 'object') {
          affectedHashes.add(tKey);
        }
      }
    }

    const allColdSources = cold.listCanvasSources(undefined, true);
    const coldSourceById = new Map(allColdSources.map(s => [s.id, s]));
    const hasRecordedMigratedVersions = Boolean(migMeta?.migratedVersions && typeof migMeta.migratedVersions === 'object');
    const recordedMigratedSourceIds = new Set(
      Object.keys(migMeta?.migratedVersions ?? {}).map(k => k.slice(0, k.lastIndexOf(':'))),
    );
    const findVersionHold = db.prepare(
      "SELECT 1 FROM ref_holds WHERE holder_kind=? AND holder_id=? AND target_kind='version' AND target_key=? LIMIT 1",
    );

    for (const artifact of parsedArtifacts) {
      const isPreV4Artifact = migratedFromV3 && (
        hasRecordedMigratedVersions
          ? recordedMigratedSourceIds.has(artifact.id)
          : (!migMeta?.completedAt || artifact.createdAt <= migMeta.completedAt)
      );
      const versionKey = artifact.versionKey ?? makeVersionKey(artifact.id, artifact.version, artifact.parseGeneration ?? 0);
      const existingSource = coldSourceById.get(artifact.id);
      const hasWorkspaceHold = migratedFromV3 && Boolean(findVersionHold.get('workspace', artifact.workspaceId, versionKey));
      // Older temporary-session closes could erase the promotion event. After the first repair,
      // a normal note citing a consistently shared version is insufficient evidence of private delivery.
      const repairedSharedSource = repairVersion >= 1 && isPreV4Artifact
        && !artifact.temporary && !existingSource?.temporary && !hasWorkspaceHold
        && Boolean(findVersionHold.get('canvas_source', artifact.id, versionKey));
      const classified = classifyMigratedArtifact(artifact, provenance, {
        forceReclassifyV3: isPreV4Artifact,
        inferDeliveryFromNotes: !repairedSharedSource,
      });
      let effectiveTemporary = Boolean(artifact.temporary || existingSource?.temporary || (isPreV4Artifact && classified.temporary));

      // Reconcile hot `status='deleted'` vs cold `lifecycle='active'` left over from legacy `artifact.delete`.
      if (artifact.status === 'deleted') {
        if (effectiveTemporary) {
          tempArtifactIds.add(artifact.id);
          privateArtifactOwnerById.set(artifact.id, artifact.workspaceId);
        }
        if (existingSource && existingSource.lifecycle !== 'deleted') {
          cold.upsertCanvasSource({ ...existingSource, lifecycle: 'deleted', updatedAt: new Date().toISOString() });
        }
        cold.removeHolds('canvas_source', artifact.id);
        const vks = cold.listSourceVersionKeysForSource(artifact.id);
        for (const vk of vks) {
          affectedVersionKeys.add(vk);
          const sv = cold.getSourceVersion(vk);
          if (sv?.sourceHash) affectedHashes.add(sv.sourceHash);
          if (artifact.temporary || existingSource?.temporary) {
            cold.removeHold('workspace', artifact.workspaceId, 'version', vk);
          }
        }
        if (artifact.hash) {
          affectedHashes.add(artifact.hash);
          if ((artifact.temporary || existingSource?.temporary) && !cold.hasWorkspaceVersionHoldForObject(artifact.workspaceId, artifact.hash)) {
            cold.removeHold('workspace', artifact.workspaceId, 'object', artifact.hash);
          }
        }
        continue;
      }

      // Repair v3-migrated classification in BOTH directions without EVER flipping v4-native temporary
      // uploads or v4-native promoted shared canvas sources (even after temp close deletes temp events)!
      if (migratedFromV3) {
        const hasNoteDeliveryHold = Boolean(findVersionHold.get('note_delivery', artifact.workspaceId, versionKey));
        const wasPromoted = provenance.promotedSourceIds.has(artifact.id);
        const restoreV3DeliveryPrivacy = isPreV4Artifact && classified.deliveryRetained;
        const restoreNativeWorkspacePrivacy = hasWorkspaceHold && !wasPromoted;
        if ((restoreV3DeliveryPrivacy || restoreNativeWorkspacePrivacy) && (!artifact.temporary || !existingSource?.temporary)) {
          // Restore privacy ONLY for provably v3-migrated delivery-retained files OR v4-native temporary
          // uploads holding an active `workspace` version hold with zero `source.promoted` event.
          const patched: Artifact = { ...artifact, temporary: true };
          putRecord.run('artifacts', artifact.id, JSON.stringify(patched));
          if (existingSource) {
            cold.upsertCanvasSource({ ...existingSource, temporary: true, workspaceId: artifact.workspaceId });
          }
          cold.removeHolds('canvas_source', artifact.id);
          if (restoreV3DeliveryPrivacy) {
            addCanonicalArtifactHolds(cold, artifact, versionKey, true, true);
          } else {
            addCanonicalArtifactHolds(cold, artifact, versionKey, true, false);
          }
          effectiveTemporary = true;
        } else if (
          isPreV4Artifact
          && !classified.deliveryRetained
          && provenance.sessionByWorkspace.get(artifact.workspaceId)?.mode !== 'temporary'
          && !provenance.uploadedInTemporaryWorkspaceIds.has(artifact.id)
          && provenance.uploadedInNormalWorkspaceIds.has(artifact.id)
          && artifact.temporary
          && hasNoteDeliveryHold
          && !hasWorkspaceHold
        ) {
          // Only reverse flags demonstrably set by an earlier migration pass (pre-v4, normal upload event,
          // note_delivery hold with zero workspace hold) — never flip native v4 `temporary:true` uploads!
          const patched: Artifact = { ...artifact };
          delete patched.temporary;
          putRecord.run('artifacts', artifact.id, JSON.stringify(patched));
          if (existingSource) {
            cold.upsertCanvasSource({ ...existingSource, temporary: false, workspaceId: artifact.workspaceId });
          }
          cold.removeHold('note_delivery', artifact.workspaceId, 'version', versionKey);
          cold.removeHold('note_delivery', artifact.workspaceId, 'object', artifact.hash);
          addCanonicalArtifactHolds(cold, artifact, versionKey, false, false);
          effectiveTemporary = false;
        }
      }

      if (effectiveTemporary) {
        tempArtifactIds.add(artifact.id);
        privateArtifactOwnerById.set(artifact.id, artifact.workspaceId);
      }

      if (hasLegacyHolds) {
        const legacyHeld = Boolean(
          db.prepare("SELECT 1 FROM ref_holds WHERE holder_kind='source' AND holder_id=? LIMIT 1").get(artifact.id)
          || db.prepare("SELECT 1 FROM ref_holds WHERE holder_kind='version' AND holder_id=? LIMIT 1").get(versionKey),
        );
        if (legacyHeld) {
          addCanonicalArtifactHolds(cold, artifact, versionKey, effectiveTemporary, isPreV4Artifact && classified.deliveryRetained);
        }
      }
    }

    // Re-read cold sources AFTER classification updates so flipped artifacts use their final `temporary` flag.
    for (const src of cold.listCanvasSources(undefined, true)) {
      if (src.temporary) {
        tempArtifactIds.add(src.id);
        if (src.workspaceId && !privateArtifactOwnerById.has(src.id)) {
          privateArtifactOwnerById.set(src.id, src.workspaceId);
        }
      }
    }

    // Backfill missing v3 task/message/snapshot `versionKey` & holds (and strip unauthorized private
    // copies from child snapshots) BEFORE purging unheld cold versions!
    if (migratedFromV3) {
      backfillTaskAndSnapshotBindings(db, cold, {
        fromV3Migration: false,
        migratedAt: migMeta?.completedAt,
        recordedMigratedVersions: migMeta?.migratedVersions,
        privateArtifactOwnerById,
      });
    }

    // Scan ALL cold sources:
    // 1) Release any stale `workspace` holds left behind on non-temporary (promoted/shared) sources.
    // 2) For sources marked `lifecycle='deleted'` (including already-closed temporary sessions whose hot
    //    `artifacts` record has already been removed), release remaining ownership holds so orphaned cold
    //    versions & raw objects are reclaimed.
    for (const src of cold.listCanvasSources(undefined, true)) {
      if (src.temporary) tempArtifactIds.add(src.id);
      const vks = cold.listSourceVersionKeysForSource(src.id);
      if (!src.temporary) {
        for (const vk of vks) {
          const wsHolders = db.prepare(
            "SELECT holder_id FROM ref_holds WHERE holder_kind='workspace' AND target_kind='version' AND target_key=?",
          ).all(vk).map(r => String(r.holder_id));
          if (!wsHolders.length) continue;
          const sv = cold.getSourceVersion(vk);
          const objHash = sv?.sourceHash ?? src.sourceHash;
          for (const wsId of wsHolders) {
            cold.removeHold('workspace', wsId, 'version', vk);
            if (objHash && !cold.hasWorkspaceVersionHoldForObject(wsId, objHash)) {
              cold.removeHold('workspace', wsId, 'object', objHash);
            }
          }
          affectedVersionKeys.add(vk);
          if (objHash) affectedHashes.add(objHash);
        }
      }
      if (src.lifecycle !== 'deleted') continue;
      cold.removeHolds('canvas_source', src.id);
      if (src.temporary && src.workspaceId) {
        if (!activeWorkspaceIds.has(src.workspaceId)) {
          cold.removeHolds('workspace', src.workspaceId);
        } else {
          for (const vk of vks) cold.removeHold('workspace', src.workspaceId, 'version', vk);
          if (src.sourceHash && !cold.hasWorkspaceVersionHoldForObject(src.workspaceId, src.sourceHash)) {
            cold.removeHold('workspace', src.workspaceId, 'object', src.sourceHash);
          }
        }
      }
      for (const vk of vks) {
        affectedVersionKeys.add(vk);
        const sv = cold.getSourceVersion(vk);
        if (sv?.sourceHash) affectedHashes.add(sv.sourceHash);
      }
      if (src.sourceHash) affectedHashes.add(src.sourceHash);
    }

    if (hasLegacyHolds) {
      db.prepare("DELETE FROM ref_holds WHERE holder_kind IN ('source','version')").run();
    }

    // Purge any affected cold versions that now have zero remaining holds, and enqueue unheld objects for GC.
    for (const vk of affectedVersionKeys) {
      cold.deleteSourceVersionData(vk);
    }
    const gcCandidates = [...affectedHashes].filter(h => shaPattern.test(h) && !cold.hasAnyHold('object', h));
    if (gcCandidates.length) {
      const pendingRow = db.prepare("SELECT body FROM metadata WHERE key='temporary_artifact_cleanup'").get();
      const merged = [...new Set([...(pendingRow ? JSON.parse(String(pendingRow.body)) as string[] : []), ...gcCandidates])];
      db.prepare("INSERT INTO metadata(key,body) VALUES('temporary_artifact_cleanup',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
        .run(JSON.stringify(merged));
    }

    reserveLegacyFileAliases(db, provenance.sessions, tempArtifactIds);

    db.prepare("INSERT INTO metadata(key,body) VALUES('schemaMigrationV4Repair',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
      .run(JSON.stringify({ version: V4_REPAIR_VERSION, completedAt: new Date().toISOString() }));
    db.exec('COMMIT');
    return true;
  } catch (cause) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw cause;
  }
}

function fullFingerprint(db: DatabaseSync): string {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name").all() as Array<{ name: string }>)
    .map(row => row.name);
  const parts: unknown[] = [
    db.prepare("SELECT key,body FROM metadata WHERE key!='runtime_owner' ORDER BY key").all(),
    db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all(),
  ];
  for (const table of tables) {
    if (table === 'metadata' || table === 'records') continue;
    parts.push([table, db.prepare(`SELECT * FROM "${table}"`).all()]);
  }
  return digest(parts);
}

/**
 * Incremental, non-destructive physical migration from schemaVersion 3 -> 4.
 * Never resets conversation history (unlike storageV3.ts).
 * Older app builds check `installed > 3` in storageV3.ts and safely refuse to open v4 DBs.
 */
export function migrateStorageToV4(
  db: DatabaseSync,
  location: string,
  artifactDirectory = path.join(path.dirname(location), 'artifacts'),
): { changed: boolean; backupPath?: string } {
  const row = db.prepare("SELECT body FROM metadata WHERE key='schemaVersion'").get();
  const installed = row ? Number(JSON.parse(String(row.body))) : 0;
  if (installed === CURRENT_SCHEMA_VERSION) {
    // Ensure all cold tables/indexes exist idempotently and repair legacy v4 holds/aliases if needed.
    installColdTables(db);
    const repaired = repairExistingV4Database(db);
    return { changed: repaired };
  }
  if (installed > CURRENT_SCHEMA_VERSION) {
    throw new Error('数据库来自更新版本，拒绝打开；请使用对应应用版本。');
  }
  if (installed !== 3) {
    throw new Error(`无法从 schemaVersion=${installed} 增量迁移到 v4。`);
  }

  const hasData = Boolean(
    db.prepare('SELECT 1 FROM records LIMIT 1').get()
    || db.prepare("SELECT 1 FROM metadata WHERE key NOT IN ('runtime_owner','schemaVersion') LIMIT 1").get(),
  );
  let backupPath: string | undefined;
  const beforeFingerprint = fullFingerprint(db);

  if (hasData && location !== ':memory:') {
    const directory = path.join(path.dirname(location), 'backups', `schema-v4-${Date.now()}-${randomUUID().slice(0, 8)}`);
    mkdirSync(directory, { recursive: true });
    backupPath = path.join(directory, 'previous.sqlite');
    try {
      db.prepare('VACUUM INTO ?').run(backupPath);
      const { DatabaseSync: DbCtor } = db.constructor as unknown as { DatabaseSync?: typeof DatabaseSync } & { new(p: string, o?: { readOnly?: boolean }): DatabaseSync };
      const verify = new (DbCtor ?? (db.constructor as new (p: string, o?: { readOnly?: boolean }) => DatabaseSync))(backupPath, { readOnly: true });
      try {
        if (verify.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || fullFingerprint(verify) !== beforeFingerprint) {
          throw new Error('v4 增量迁移前备份校验失败，已保留原数据库。');
        }
      } finally {
        verify.close();
      }
      writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
        format: 'tuji-incremental-migration-backup-v4',
        createdAt: new Date().toISOString(),
        database: 'previous.sqlite',
        fingerprint: beforeFingerprint,
        artifactDirectory: path.resolve(artifactDirectory),
      }, null, 2));
    } catch (cause) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* ignore */ }
      throw cause;
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    if (fullFingerprint(db) !== beforeFingerprint) {
      throw new Error('备份后数据库发生变化，已中止 v4 增量迁移。');
    }
    installColdTables(db);
    const cold = new ColdSourceStore(db);

    // Analyze sessions, tasks, messages & note provenance so temporary-delivered artifacts stay private.
    const provenance = analyzeArtifactProvenance(db);
    const { sessions, sessionByWorkspace, sessionById } = provenance;

    // Backfill artifacts into cold tables (keeping records untouched for smooth compatibility,
    // while stripping hot chunks in subsequent commits).
    const artifactRows = db.prepare("SELECT id, body FROM records WHERE kind='artifacts'").all();
    const putRecord = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body');
    const tempArtifactIds = new Set<string>();
    const privateArtifactOwnerById = new Map<string, string>();
    const migratedVersions: Record<string, { versionKey: string; hash: string; parseGeneration: number }> = {};
    for (const entry of artifactRows) {
      const artifact = JSON.parse(String(entry.body)) as Artifact;
      const { canvasId, temporary, deliveryRetained } = classifyMigratedArtifact(artifact, provenance);
      if (temporary) {
        tempArtifactIds.add(artifact.id);
        privateArtifactOwnerById.set(artifact.id, artifact.workspaceId);
      }
      const parseGeneration = artifact.parseGeneration ?? (artifact.chunks.length || artifact.status === 'ready' ? 1 : 0);
      const versionKey = artifact.versionKey ?? makeVersionKey(artifact.id, artifact.version, parseGeneration);
      if (artifact.status !== 'deleted') {
        migratedVersions[`${artifact.id}:${artifact.version}`] = { versionKey, hash: artifact.hash, parseGeneration };
      }
      const format = ColdSourceStore.inferFormatFromMime(artifact.mimeType, artifact.name);
      const capabilities = ColdSourceStore.capabilitiesForFormat(format, artifact.visualState);
      const brief = ColdSourceStore.buildBrief(artifact, format);

      cold.upsertCanvasSource({
        id: artifact.id,
        canvasId,
        folderPath: artifact.folderPath ?? '/',
        name: artifact.name,
        currentVersion: artifact.version,
        currentParseGeneration: parseGeneration,
        currentVersionKey: versionKey,
        lifecycle: artifact.status === 'deleted' ? 'deleted' : 'active',
        temporary,
        workspaceId: artifact.workspaceId,
        createdAt: artifact.createdAt,
        updatedAt: artifact.createdAt,
      });

      cold.upsertSourceVersion({
        versionKey,
        sourceId: artifact.id,
        canvasId,
        version: artifact.version,
        parseGeneration,
        sourceHash: artifact.hash,
        name: artifact.name,
        mimeType: artifact.mimeType,
        format,
        size: artifact.size,
        ingestPhase: artifact.status === 'ready' ? 'ready' : artifact.status === 'partial' ? 'partial' : 'failed',
        status: artifact.status,
        capabilities,
        metrics: {
          ...(artifact.pages ? { pages: artifact.pages } : {}),
          chunks: artifact.chunks.length,
        },
        brief,
        visualState: artifact.visualState,
        width: artifact.width,
        height: artifact.height,
        firstFrameOnly: artifact.firstFrameOnly,
        pages: artifact.pages,
        ocrPages: artifact.ocrPages,
        failedPages: artifact.failedPages,
        error: artifact.error,
        createdAt: artifact.createdAt,
      });

      if (artifact.chunks.length) {
        cold.saveChunks(versionKey, artifact.id, canvasId, artifact.chunks);
      }
      addCanonicalArtifactHolds(cold, artifact, versionKey, temporary, deliveryRetained);

      // Update hot artifact record with versionKey metadata & strip chunks from hot JSON
      // (chunks now live in cold SQLite table `source_chunks`!).
      const hotArtifact: Artifact = {
        ...artifact,
        canvasId,
        sourceId: artifact.id,
        parseGeneration,
        versionKey,
        folderPath: artifact.folderPath ?? '/',
        ingestPhase: artifact.status === 'ready' ? 'ready' : artifact.status === 'partial' ? 'partial' : 'failed',
        capabilities,
        brief,
        lifecycle: artifact.status === 'deleted' ? 'deleted' : 'active',
        temporary,
        chunkCount: artifact.chunks.length,
        chunks: [],
      };
      putRecord.run('artifacts', artifact.id, JSON.stringify(hotArtifact));
    }

    // Backfill exact versionKey & task_binding/snapshot holds for legacy v3 tasks, messages, and snapshots
    // while stripping unauthorized private copies from pre-existing child snapshots.
    backfillTaskAndSnapshotBindings(db, cold, {
      fromV3Migration: true,
      recordedMigratedVersions: migratedVersions,
      privateArtifactOwnerById,
    });

    // Reserve legacy per-session `fN` aliases onto each canvas table so new v4 files never collide with `f1`.
    reserveLegacyFileAliases(db, sessions, tempArtifactIds);

    // Backfill messages & handoff progress events of normal sessions into history_records_fts.
    const messageRows = db.prepare("SELECT body FROM records WHERE kind='messages'").all();
    for (const rowItem of messageRows) {
      const msg = JSON.parse(String(rowItem.body)) as ChatMessage;
      const owner = sessionByWorkspace.get(msg.workspaceId);
      if (!owner || owner.mode === 'temporary' || !msg.text?.trim() || msg.phase === 'status') continue;
      cold.upsertHistoryFts({
        canvasId: owner.canvasId,
        sessionId: owner.id,
        taskId: msg.taskId,
        recordId: msg.id,
        kind: 'message',
        text: msg.text,
      });
    }
    const workspaceRows = db.prepare("SELECT body FROM records WHERE kind='workspaces'").all();
    for (const rowItem of workspaceRows) {
      const ws = JSON.parse(String(rowItem.body)) as Workspace;
      const owner = sessionById.get(ws.sessionId);
      if (!owner || owner.mode === 'temporary') continue;
      for (const prog of ws.progressEvents ?? []) {
        cold.upsertHistoryFts({
          canvasId: owner.canvasId,
          sessionId: owner.id,
          taskId: prog.taskId,
          recordId: prog.id,
          kind: 'progress',
          text: prog.text,
        });
      }
    }

    db.prepare("INSERT INTO metadata(key,body) VALUES('schemaVersion',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
      .run(JSON.stringify(CURRENT_SCHEMA_VERSION));
    db.prepare("INSERT INTO metadata(key,body) VALUES('schemaMigrationV4',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
      .run(JSON.stringify({ completedAt: new Date().toISOString(), backupPath: backupPath ?? null, previousFingerprint: beforeFingerprint, migratedVersions }));
    db.prepare("INSERT INTO metadata(key,body) VALUES('schemaMigrationV4Repair',?) ON CONFLICT(key) DO UPDATE SET body=excluded.body")
      .run(JSON.stringify({ version: V4_REPAIR_VERSION, completedAt: new Date().toISOString() }));
    db.exec('COMMIT');
    return { changed: true, backupPath };
  } catch (cause) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw cause;
  }
}
