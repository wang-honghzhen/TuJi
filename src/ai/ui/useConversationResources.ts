import { useMemo } from 'react';
import type { AppSnapshot, Artifact, Session } from '../domain';
import type { ToolDescriptionState } from '../toolDescriptions';

export type ConversationArtifacts = ReadonlyMap<string, readonly Artifact[]>;

/** Share the viewing session's live and inherited file versions across its message rows. */
export function useConversationResources(snapshot: AppSnapshot | null, session: Session | undefined, canvasId: string) {
  const workspace = snapshot?.workspaces.find(w => w.id === session?.workspaceId);
  const artifactsById = useMemo<ConversationArtifacts>(() => {
    const byId = new Map<string, Artifact[]>();
    if (!snapshot || !session) return byId;
    const add = (artifact: Artifact) => {
      const versions = byId.get(artifact.id);
      if (versions) versions.push(artifact);
      else byId.set(artifact.id, [artifact]);
    };
    for (const file of snapshot.artifacts) {
      if (file.workspaceId === session.workspaceId || (!file.temporary && file.canvasId === canvasId)) add(file);
    }
    const inherited = new Set(workspace?.snapshotIds);
    if (inherited.size) for (const memory of snapshot.snapshots) {
      if (!memory.revoked && inherited.has(memory.id)) memory.artifacts?.forEach(add);
    }
    return byId;
  }, [snapshot?.artifacts, snapshot?.snapshots, workspace?.snapshotIds, session?.workspaceId, canvasId]);

  const toolContext = useMemo<ToolDescriptionState | null>(() => {
    if (!snapshot) return null;
    const { graph, canvasGraphReferences, tasks, artifacts, snapshots, changes } = snapshot;
    return { graph, canvasGraphReferences, tasks, artifacts, snapshots, changes };
  }, [snapshot?.graph, snapshot?.canvasGraphReferences, snapshot?.tasks, snapshot?.artifacts, snapshot?.snapshots, snapshot?.changes]);
  return { artifactsById, toolContext };
}
