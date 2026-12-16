import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FigureInput, NodeFigure } from '@/shared/figures';
import { figureProblem } from '@/shared/figures';
import { requireValue } from './errors';

export type PreparedFigure = { figure: NodeFigure; source: string };

/** The digest binds the format and caption as well as the exact bytes. Same content can share storage. */
export function prepareFigure(raw: unknown, origin: 'input' | 'stored' = 'input'): PreparedFigure {
  const f = raw as FigureInput;
  requireValue(f && typeof f.kind === 'string' && typeof f.description === 'string' && typeof f.source === 'string', '图画必须包含类型、图注和源码');
  const problem = figureProblem(f,origin);
  requireValue(!problem, problem ?? '图画无效', 'INVALID_FIGURE');
  const {kind,source} = f, description = f.description.trim();
  const key = createHash('sha256').update(JSON.stringify([kind,description,source])).digest('hex');
  return {figure:{kind,description,key},source};
}

/** Keep immutable versions reachable by undo, review, shared documents and older snapshots. */
export function storeFigure(db: DatabaseSync, prepared: PreparedFigure) {
  requireValue(db.isTransaction, '图画必须与节点一起提交');
  db.prepare('INSERT OR IGNORE INTO node_figures(digest,source) VALUES(?,?)').run(prepared.figure.key,prepared.source);
}
export function loadFigure(db: DatabaseSync, figure: NodeFigure) {
  const source = db.prepare('SELECT source FROM node_figures WHERE digest=?').get(figure.key)?.source;
  requireValue(typeof source === 'string' && prepareFigure({...figure,source},'stored').figure.key === figure.key, '图源缺失或版本不一致', 'FIGURE_UNAVAILABLE');
  return source;
}
