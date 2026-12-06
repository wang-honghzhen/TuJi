import { Focus, GitMerge, Globe, Layers, LayoutGrid, Network, Share2, Workflow } from 'lucide-react';
import type { CanvasViewKind } from '../canvasFraming';

interface Props {
  activeView: CanvasViewKind;
  onViewChange: (view: CanvasViewKind) => void;
  neighborsActive: boolean;
  selectedScopeActive: boolean;
  canNeighbors: boolean;
  neighborsDisabledReason?: string;
  canSelected: boolean;
  onToggleNeighbors: () => void;
  onToggleSelected: () => void;
  edges: readonly { id: 'cross' | 'internal'; label: string; key: string; shown: boolean; onChange: (shown: boolean) => void }[];
  aggregation: boolean | 'mixed';
  onAggregation: () => void;
}

const VIEWS: readonly { id: CanvasViewKind; label: string; key: string; Icon: typeof LayoutGrid }[] = [
  { id: '2d', label: '二维视图', key: '1', Icon: LayoutGrid },
  { id: 'layered', label: '分层视图', key: '2', Icon: Layers },
  { id: 'sphere', label: '球体视图', key: '3', Icon: Globe },
];

export function CanvasDisplayOptions({
  activeView, onViewChange, neighborsActive, selectedScopeActive, canNeighbors, neighborsDisabledReason,
  canSelected, onToggleNeighbors, onToggleSelected, edges, aggregation, onAggregation,
}: Props) {
  return <>
    <div role="group" aria-label="画布视图" className="canvas-edge-toggles canvas-view-toggles">
      {VIEWS.map(({ id, label, key, Icon }) => (
        <button key={id} type="button" data-canvas-view-toggle={id} aria-label={label}
          aria-pressed={activeView === id} title={`${label}（${key}）`}
          onClick={() => onViewChange(id)}><Icon size={16} aria-hidden="true" /></button>
      ))}
    </div>
    <span className="canvas-toolbar-divider" aria-hidden="true" />
    <div role="group" aria-label="观察模式" className="canvas-edge-toggles canvas-scope-toggles">
      <button type="button" data-canvas-scope-toggle="neighbors" aria-label="仅邻域"
        aria-pressed={neighborsActive} disabled={!neighborsActive && !canNeighbors}
        title={neighborsActive
          ? (selectedScopeActive ? '退出仅邻域，返回仅选中范围（4）' : '退出仅邻域模式（4）')
          : canNeighbors
            ? (selectedScopeActive ? '在当前选中范围内查看焦点邻域（4）' : '仅显示焦点邻域（4）')
            : (neighborsDisabledReason ?? '先单击一个节点或关系边以启用仅邻域（4）')}
        onClick={onToggleNeighbors}><Network size={16} aria-hidden="true" /></button>
      <button type="button" data-canvas-scope-toggle="selected" aria-label="仅选中"
        aria-pressed={selectedScopeActive} disabled={!selectedScopeActive && !canSelected}
        title={selectedScopeActive ? '退出仅选中范围过滤（5）' : canSelected ? '仅显示选中与引用对象（5）' : '先选中或引用对象以启用仅选中（5）'}
        onClick={onToggleSelected}><Focus size={16} aria-hidden="true" /></button>
    </div>
    <span className="canvas-toolbar-divider" aria-hidden="true" />
    <div role="group" aria-label="画布关系" className="canvas-edge-toggles">
      {edges.map(edge => {
        const Icon = edge.id === 'cross' ? Workflow : Share2;
        return <button type="button" key={edge.id} data-canvas-edge-toggle={edge.id} data-edge-filter={edge.label}
          aria-label={edge.label} aria-pressed={edge.shown}
          title={`显示或隐藏${edge.label}（${edge.key}）`} onClick={() => edge.onChange(!edge.shown)}><Icon size={17} aria-hidden="true" /></button>;
      })}
      <button type="button" data-canvas-edge-toggle="aggregate" aria-label="收束跨子图边" aria-pressed={aggregation}
        title={aggregation === true ? '展开全部跨子图边（Shift+R）' : '收束全部跨子图边（Shift+R）'}
        onClick={onAggregation}><GitMerge size={17} aria-hidden="true" /></button>
    </div>
  </>;
}
