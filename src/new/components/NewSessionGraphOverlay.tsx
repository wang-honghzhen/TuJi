import { ChevronLeft, ChevronRight, LocateFixed } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAiStore } from '@/ai/client';
import { formatTime } from '@/ai/ui/common';
import { AiCreateSessionDialog, AiRenameSessionDialog } from '@/ai/ui/AiSessionBar';
import { layoutSessionDag, SESSION_ICON_SIZE, SESSION_NODE_HEIGHT, SESSION_NODE_WIDTH } from '../sessionGraphLayout';
import {
  buildActiveSessionItems,
  comparablePreview,
  computeLocateNodePan,
  formatRelativeSessionTime,
  sliceActiveSessionItems,
  type ActiveSessionItem,
  type SessionIndicator,
} from '../sessionGraphActive';
import { useSessionSeenStore } from '../sessionSeenStore';
import { useNewUiStore, useSidebarInsets } from '../newUiStore';
import { NewSessionIcon } from './NewSessionIcon';
import { measureActiveStripRects, useSessionGraphDismiss } from '../useSessionGraphDismiss';

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function SessionIndicatorMark({ indicator, title }: { indicator: SessionIndicator; title: string }) {
  if (indicator === 'running') {
    return <span className="new-session-indicator-spinner" data-ai-session-indicator="running" title={title} aria-hidden="true" />;
  }
  if (indicator === 'unread') {
    return <span className="new-session-indicator-dot" data-ai-session-indicator="unread" title={title} aria-hidden="true" />;
  }
  return null;
}

export function NewSessionGraphOverlay({ canvasId, currentCanvasId, onSelect }: {
  canvasId: string;
  currentCanvasId: string;
  onSelect?: (canvasId: string, sessionId: string) => void;
}) {
  const clearPreview = useNewUiStore(state => state.setPreviewCanvasId);
  const { left } = useSidebarInsets();
  const snapshot = useAiStore(state => state.snapshot);
  const activeId = useAiStore(state => state.activeSessionByCanvas[canvasId]);
  const enteredId = useAiStore(state => state.enteredSessionByCanvas[canvasId]);
  // A remembered/default session on a previewed canvas is not the user's current session.
  const currentId = canvasId === currentCanvasId && enteredId === activeId ? enteredId : undefined;
  const setActive = useAiStore(state => state.setActiveSession);
  const seenData = useSessionSeenStore(state => state.data);

  const host = useRef<HTMLDivElement>(null);
  const activeStrip = useRef<HTMLElement>(null);
  const activeRail = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; panX: number; panY: number }>();
  const panTimer = useRef<ReturnType<typeof setTimeout>>();
  const locateTimer = useRef<ReturnType<typeof setTimeout>>();

  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [topOffset, setTopOffset] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [animatingPan, setAnimatingPan] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; parentId?: string; nodeId?: string }>();
  const [renameId, setRenameId] = useState<string>();
  const [create, setCreate] = useState<{ parentId?: string }>();
  const [tooltip, setTooltip] = useState<{ title: string; subtitle?: string; x: number; y: number; width: number }>();
  const [hoveredId, setHoveredId] = useState<string>();
  const [locatedId, setLocatedId] = useState<string>();
  const [showAllActive, setShowAllActive] = useState(false);
  const [railScroll, setRailScroll] = useState({ left: false, right: false });
  const [nowMs, setNowMs] = useState(() => Date.now());

  const sessions = useMemo(
    () => (snapshot?.sessions ?? []).filter(session => session.mode !== 'temporary' && session.canvasId === canvasId && session.lifecycle !== 'deleted'),
    [snapshot?.sessions, canvasId],
  );
  const renameSession = sessions.find(session => session.id === renameId);
  const sessionKey = JSON.stringify(sessions.map(session => [session.id, session.title, session.mode, session.workspaceId, session.createdAt]));

  const firstByWorkspace = useMemo(() => {
    const first = new Map<string, string>();
    for (const message of snapshot?.messages ?? []) {
      if (message.role === 'user' && !first.has(message.workspaceId)) {
        first.set(message.workspaceId, message.text.replace(/\s+/g, ' ').trim());
      }
    }
    return first;
  }, [snapshot?.messages]);

  const activeItems = useMemo(
    () => buildActiveSessionItems(sessions, snapshot, currentId, seenData),
    [sessions, snapshot?.tasks, snapshot?.messages, snapshot?.events, currentId, seenData],
  );
  const { visible: visibleActiveItems, hiddenCount: hiddenActiveCount } = useMemo(
    () => sliceActiveSessionItems(activeItems, showAllActive),
    [activeItems, showAllActive],
  );
  const activityById = useMemo(
    () => new Map<string, ActiveSessionItem>(activeItems.map(item => [item.session.id, item])),
    [activeItems],
  );
  const hasActiveStrip = visibleActiveItems.length > 0;

  const edges = useMemo(
    () => (snapshot?.inheritanceEdges ?? []).filter(edge => edge.canvasId === canvasId),
    [snapshot?.inheritanceEdges, canvasId],
  );
  const edgeKey = JSON.stringify(edges.map(edge => [edge.id, edge.parentSessionId, edge.childSessionId]));
  const layout = useMemo(() => layoutSessionDag(sessions, edges), [sessionKey, edgeKey]);
  const points = useMemo(() => new Map(layout.nodes.map(node => [node.session.id, node])), [layout.nodes]);

  const effectiveTopOffset = hasActiveStrip ? topOffset : 0;
  const stageHeight = Math.max(0, viewport.height - effectiveTopOffset);
  const canPan = sessions.length > 0 && (layout.width + 64 > viewport.width || layout.height + 64 > stageHeight);
  const emphasisId = hoveredId ?? locatedId;

  const getActiveStripRects = useCallback(() => measureActiveStripRects(activeStrip.current), []);

  useSessionGraphDismiss({
    canvasId,
    nodes: layout.nodes,
    left,
    viewport,
    topOffset: effectiveTopOffset,
    pan,
    getActiveStripRects,
    suspended: dragging || !!menu || !!create || !!renameSession,
    onDismiss: clearPreview,
  });

  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!hasActiveStrip) { setTopOffset(0); return; }
    const strip = activeStrip.current;
    if (!strip) return;
    const measure = () => {
      const next = Math.ceil(strip.getBoundingClientRect().height);
      setTopOffset(prev => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [hasActiveStrip]);

  const syncRailScroll = useCallback(() => {
    const rail = activeRail.current;
    if (!rail) {
      setRailScroll(prev => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const maxScroll = rail.scrollWidth - rail.clientWidth;
    const nextLeft = rail.scrollLeft > 2;
    const nextRight = maxScroll - rail.scrollLeft > 2;
    setRailScroll(prev => (prev.left === nextLeft && prev.right === nextRight ? prev : { left: nextLeft, right: nextRight }));
  }, []);

  useLayoutEffect(() => {
    if (!hasActiveStrip) {
      setRailScroll({ left: false, right: false });
      return;
    }
    const rail = activeRail.current;
    if (!rail) return;
    syncRailScroll();
    const observer = new ResizeObserver(syncRailScroll);
    observer.observe(rail);
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || rail.scrollWidth <= rail.clientWidth + 1) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1;
      const delta = event.deltaY * scale;
      if (!delta) return;
      event.preventDefault();
      rail.scrollLeft = Math.max(0, Math.min(rail.scrollWidth - rail.clientWidth, rail.scrollLeft + delta));
      setTooltip(undefined);
      syncRailScroll();
    };
    rail.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      observer.disconnect();
      rail.removeEventListener('wheel', onWheel);
    };
  }, [hasActiveStrip, visibleActiveItems.length, showAllActive, syncRailScroll]);

  useEffect(() => {
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    clearTimeout(panTimer.current);
    clearTimeout(locateTimer.current);
    setPan({ x: 0, y: 0 });
    drag.current = undefined;
    setDragging(false);
    setAnimatingPan(false);
    setMenu(undefined);
    setTooltip(undefined);
    setHoveredId(undefined);
    setLocatedId(undefined);
    setShowAllActive(false);
    if (activeRail.current) activeRail.current.scrollLeft = 0;
  }, [canvasId]);

  useEffect(() => {
    if (!canPan) {
      clearTimeout(panTimer.current);
      setAnimatingPan(false);
      setPan({ x: 0, y: 0 });
      drag.current = undefined;
      setDragging(false);
    }
  }, [canPan]);

  useEffect(() => () => {
    clearTimeout(panTimer.current);
    clearTimeout(locateTimer.current);
  }, []);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('[aria-modal="true"]')) {
        if (menu) setMenu(undefined);
        else clearPreview(null);
      }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [clearPreview, menu]);

  const enterSession = (sessionId: string) => {
    if (onSelect) {
      onSelect(canvasId, sessionId);
    } else {
      setActive(canvasId, sessionId);
      useSessionSeenStore.getState().markSessionSeen(sessionId, snapshot);
    }
    clearPreview(null);
  };

  const scrollRailBy = (direction: -1 | 1) => {
    const rail = activeRail.current;
    if (!rail) return;
    const step = Math.max(240, Math.round(rail.clientWidth * 0.65));
    setTooltip(undefined);
    rail.scrollBy({ left: direction * step, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };

  const locateInGraph = (sessionId: string) => {
    const node = points.get(sessionId);
    if (!node) return;
    setTooltip(undefined);
    setMenu(undefined);
    if (canPan) {
      const target = computeLocateNodePan(node, viewport, effectiveTopOffset);
      clearTimeout(panTimer.current);
      if (prefersReducedMotion()) {
        setAnimatingPan(false);
      } else {
        setAnimatingPan(true);
        panTimer.current = setTimeout(() => setAnimatingPan(false), 280);
      }
      setPan(target);
    }
    clearTimeout(locateTimer.current);
    setLocatedId(sessionId);
    locateTimer.current = setTimeout(() => setLocatedId(prev => (prev === sessionId ? undefined : prev)), 1500);
  };

  const showAnchorTooltip = (anchor: HTMLElement, text: string | undefined, subtitle?: string) => {
    if (!text) { setTooltip(undefined); return; }
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(300, Math.max(160, window.innerWidth - left - 24));
    const maxY = Math.max(12, window.innerHeight - 96);
    setTooltip({
      title: text,
      subtitle,
      width,
      x: Math.max(left + width / 2 + 12, Math.min(rect.x + rect.width / 2, window.innerWidth - width / 2 - 12)),
      y: Math.max(12, Math.min(rect.bottom + 6, maxY)),
    });
  };

  const showEntryTooltip = (entry: HTMLElement, item: ActiveSessionItem) => {
    const titleEl = entry.querySelector<HTMLElement>('.new-session-active-title');
    const summaryEl = entry.querySelector<HTMLElement>('.new-session-active-summary');
    const titleClipped = Boolean(titleEl && titleEl.scrollWidth > titleEl.clientWidth + 1);
    const summaryClipped = Boolean(summaryEl && summaryEl.scrollWidth > summaryEl.clientWidth + 1);
    if (!titleClipped && !summaryClipped) { setTooltip(undefined); return; }
    const distinctSummary = summaryClipped && item.summary && item.summary !== item.session.title ? item.summary : undefined;
    if (titleClipped) showAnchorTooltip(entry, item.session.title, distinctSummary);
    else showAnchorTooltip(entry, distinctSummary);
  };

  const moveEntryFocus = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const rail = activeRail.current;
    if (!rail) return;
    const buttons = [...rail.querySelectorAll<HTMLButtonElement>('[data-ai-active-session], [data-ai-active-more]')];
    if (buttons.length < 2) return;
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = Math.min(buttons.length - 1, index + 1);
    else if (event.key === 'ArrowLeft') nextIndex = Math.max(0, index - 1);
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = buttons.length - 1;
    if (nextIndex < 0 || nextIndex === index) return;
    event.preventDefault();
    const target = buttons[nextIndex];
    target.focus();
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };

  const canScrollRail = railScroll.left || railScroll.right;
  const totalActiveCount = activeItems.length;

  return <>
    <div
      ref={host}
      className="new-session-graph-overlay"
      style={{ left, right: 0 }}
      data-ai-session-graph
      data-ai-graph-can-pan={canPan}
      onContextMenu={event => {
        event.preventDefault();
        event.stopPropagation();
        setTooltip(undefined);
        const target = event.target as Element;
        const hit = target.closest<HTMLElement>('[data-ai-session-node], [data-ai-active-session], [data-ai-active-item]');
        const id = hit?.dataset.aiSessionNode ?? hit?.dataset.aiActiveSession ?? hit?.dataset.aiActiveItem;
        const candidates = sessions.filter(session => session.mode !== 'temporary');
        const parentId = candidates.find(session => session.id === id)?.id
          ?? (!id ? candidates.find(session => session.id === activeId)?.id ?? candidates[0]?.id : undefined);
        if (sessions.length && !parentId) return;
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu({
          x: Math.max(rect.left + 8, Math.min(event.clientX, window.innerWidth - 180)),
          y: Math.max(8, Math.min(event.clientY, window.innerHeight - (id ? 96 : 60))),
          parentId,
          nodeId: id,
        });
      }}
      onPointerDown={event => {
        if (!(event.target as Element).closest('[data-ai-session-menu]')) setMenu(undefined);
      }}
    >
      {hasActiveStrip && (
        <section
          ref={activeStrip}
          className="new-session-active-strip"
          aria-label="当前画布活跃会话"
          data-ai-active-strip
        >
          <div className="new-session-active-head">
            <div className="new-session-active-label" data-ai-active-label>
              <span className="new-session-active-heading">活跃会话</span>
              <span className="new-session-active-count">
                {hiddenActiveCount > 0 ? `最近 ${visibleActiveItems.length} / ${totalActiveCount}` : `${totalActiveCount}`}
              </span>
            </div>
            {canScrollRail && <span className="new-session-active-hint" aria-hidden="true">滚轮横向滚动</span>}
          </div>

          <div className="new-session-active-rail-wrap">
            {railScroll.left && (
              <button
                type="button"
                className="new-session-active-scroll new-session-active-scroll-left"
                data-ai-active-control="scroll-left"
                aria-label="向左滚动活跃会话"
                onMouseEnter={() => setTooltip(undefined)}
                onClick={() => scrollRailBy(-1)}
              >
                <ChevronLeft size={15} aria-hidden="true" />
              </button>
            )}
            <div
              ref={activeRail}
              role="list"
              className="new-session-active-rail"
              data-ai-active-rail
              data-fade-left={railScroll.left}
              data-fade-right={railScroll.right}
              onScroll={() => { setTooltip(undefined); syncRailScroll(); }}
            >
              {visibleActiveItems.map((item, index) => {
                const sessionId = item.session.id;
                const relative = formatRelativeSessionTime(item.lastActiveAt, nowMs);
                const exactTitle = `最近活跃：${formatTime(item.lastActiveAt)} · 创建：${formatTime(item.session.createdAt)}`;
                const highlighted = emphasisId === sessionId;
                const canLocate = canPan && points.has(sessionId);
                return (
                  <div
                    key={sessionId}
                    role="listitem"
                    className="new-session-active-item"
                    data-ai-active-item={sessionId}
                    data-indicator={item.indicator}
                    data-active={item.isCurrent}
                    data-highlighted={highlighted}
                    onMouseEnter={() => setHoveredId(sessionId)}
                    onMouseLeave={() => { setHoveredId(prev => (prev === sessionId ? undefined : prev)); setTooltip(undefined); }}
                  >
                    <button
                      type="button"
                      className="new-session-btn new-session-active-entry"
                      data-ai-active-session={sessionId}
                      data-indicator={item.indicator}
                      data-active={item.isCurrent}
                      data-highlighted={highlighted}
                      aria-label={`进入会话：${item.session.title}${item.indicatorTitle ? `（${item.indicatorTitle}）` : ''}`}
                      aria-pressed={item.isCurrent}
                      onMouseEnter={event => showEntryTooltip(event.currentTarget, item)}
                      onMouseLeave={() => setTooltip(undefined)}
                      onFocus={event => { setHoveredId(sessionId); showEntryTooltip(event.currentTarget, item); }}
                      onBlur={() => { setHoveredId(prev => (prev === sessionId ? undefined : prev)); setTooltip(undefined); }}
                      onKeyDown={event => moveEntryFocus(event, index)}
                      onClick={() => enterSession(sessionId)}
                    >
                      <span className="new-session-active-icon">
                        <NewSessionIcon
                          mode={item.session.mode === 'design' ? 'design' : 'explore'}
                          size={36}
                          phase={index}
                          active={item.isCurrent || highlighted}
                        />
                      </span>
                      <span className="new-session-active-info">
                        <span className="new-session-active-title-row">
                          <span className="new-session-active-title">{item.session.title}</span>
                          <SessionIndicatorMark indicator={item.indicator} title={item.indicatorTitle} />
                        </span>
                        <span className="new-session-active-summary">{item.summary}</span>
                        <time className="new-session-active-time" dateTime={item.lastActiveAt} title={exactTitle}>
                          {relative}
                        </time>
                      </span>
                    </button>
                    {canLocate && (
                      <button
                        type="button"
                        className="new-session-active-locate"
                        data-ai-active-control="locate"
                        data-ai-active-locate={sessionId}
                        title="在下方会话图中定位"
                        aria-label={`在会话图中定位：${item.session.title}`}
                        onMouseEnter={() => setTooltip(undefined)}
                        onFocus={() => { setHoveredId(sessionId); setTooltip(undefined); }}
                        onBlur={() => setHoveredId(prev => (prev === sessionId ? undefined : prev))}
                        onClick={event => { event.stopPropagation(); locateInGraph(sessionId); }}
                      >
                        <LocateFixed size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
              {hiddenActiveCount > 0 && (
                <button
                  type="button"
                  className="new-session-active-more"
                  data-ai-active-more
                  onMouseEnter={() => setTooltip(undefined)}
                  onKeyDown={event => moveEntryFocus(event, visibleActiveItems.length)}
                  onClick={() => setShowAllActive(true)}
                >
                  <span>展开全部</span>
                  <small>+{hiddenActiveCount}</small>
                </button>
              )}
            </div>
            {railScroll.right && (
              <button
                type="button"
                className="new-session-active-scroll new-session-active-scroll-right"
                data-ai-active-control="scroll-right"
                aria-label="向右滚动活跃会话"
                onMouseEnter={() => setTooltip(undefined)}
                onClick={() => scrollRailBy(1)}
              >
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
          <div aria-hidden="true" className="new-session-active-divider" />
        </section>
      )}

      <div
        className="new-session-graph-stage"
        style={{ top: effectiveTopOffset, cursor: canPan ? (dragging ? 'grabbing' : 'grab') : 'default' }}
        data-ai-session-stage
        onPointerDown={event => {
          if (!canPan || event.button !== 0 || (event.target as Element).closest('button')) return;
          clearTimeout(panTimer.current);
          setAnimatingPan(false);
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
          setDragging(true);
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start?.pointerId === event.pointerId) {
            setTooltip(undefined);
            setPan({ x: start.panX + event.clientX - start.x, y: start.panY + event.clientY - start.y });
          }
        }}
        onPointerUp={event => {
          if (drag.current?.pointerId === event.pointerId) {
            drag.current = undefined;
            setDragging(false);
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancel={() => { drag.current = undefined; setDragging(false); }}
      >
        {!sessions.length && <p className="new-session-graph-empty" data-ai-session-empty>暂无会话记录，创建一个或者聊天以开启会话</p>}
        <div
          className="new-session-graph-space"
          data-animating={animatingPan || undefined}
          style={{ transform: `translate(${24 + pan.x}px, ${stageHeight / 2 + pan.y}px)` }}
          data-ai-graph-pan={`${pan.x},${pan.y}`}
        >
          <svg className="new-session-graph-lines" aria-hidden="true">
            <defs>
              <linearGradient
                id="session-thread-gold"
                gradientUnits="userSpaceOnUse"
                x1={SESSION_NODE_WIDTH / 2}
                y1={0}
                x2={Math.max(SESSION_NODE_WIDTH / 2 + 1, layout.width - SESSION_NODE_WIDTH / 2)}
                y2={0}
              >
                <stop stopColor="#936d2e" />
                <stop offset=".55" stopColor="#f1cd86" />
                <stop offset="1" stopColor="#aa8246" />
              </linearGradient>
            </defs>
            {edges.map(edge => {
              const parent = points.get(edge.parentSessionId);
              const child = points.get(edge.childSessionId);
              if (!parent || !child) return null;
              const start = parent.x + SESSION_ICON_SIZE / 2;
              const end = child.x - SESSION_ICON_SIZE / 2;
              const bend = (start + end) / 2;
              const edgeActive = edge.parentSessionId === currentId || edge.childSessionId === currentId;
              const edgeHighlighted = Boolean(emphasisId && (edge.parentSessionId === emphasisId || edge.childSessionId === emphasisId));
              return (
                <path
                  key={edge.id}
                  d={`M ${start} ${parent.y} C ${bend} ${parent.y}, ${bend} ${child.y}, ${end} ${child.y}`}
                  stroke="url(#session-thread-gold)"
                  strokeWidth="1"
                  fill="none"
                  data-ai-session-edge={edge.id}
                  data-active={edgeActive}
                  data-highlighted={edgeHighlighted || undefined}
                />
              );
            })}
          </svg>
          {layout.nodes.map((node, index) => {
            const sessionId = node.session.id;
            const first = firstByWorkspace.get(node.session.workspaceId) ?? '尚未开始聊天';
            const titleText = comparablePreview(node.session.title);
            const firstText = comparablePreview(first);
            const repeated = Boolean(titleText) && (titleText === firstText || (/(?:…|\.{3})$/.test(node.session.title.trim()) && firstText.startsWith(titleText)));
            const activity = activityById.get(sessionId);
            const indicator = activity?.indicator ?? 'none';
            const indicatorTitle = activity?.indicatorTitle ?? '';
            const showTitle = (element: HTMLElement) => {
              const label = element.querySelector<HTMLElement>('.new-session-graph-name');
              if (!label) return;
              const clipped = label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight;
              const details = repeated && first !== node.session.title
                ? first.slice(0, 160) + (first.length > 160 ? '…' : '')
                : clipped ? node.session.title : undefined;
              showAnchorTooltip(label, details);
            };
            return (
              <button
                key={sessionId}
                type="button"
                className="new-session-btn new-session-graph-node"
                style={{ left: node.x - SESSION_NODE_WIDTH / 2, top: node.y - SESSION_ICON_SIZE / 2, width: SESSION_NODE_WIDTH, height: SESSION_NODE_HEIGHT }}
                data-ai-session-node={sessionId}
                data-ai-session-depth={node.depth}
                data-active={currentId === sessionId}
                data-highlighted={emphasisId === sessionId || undefined}
                data-located={locatedId === sessionId || undefined}
                data-indicator={indicator}
                aria-label={`进入会话：${node.session.title}${indicatorTitle ? `（${indicatorTitle}）` : ''}`}
                aria-pressed={currentId === sessionId}
                onMouseEnter={event => { setHoveredId(sessionId); showTitle(event.currentTarget); }}
                onMouseLeave={() => { setHoveredId(prev => (prev === sessionId ? undefined : prev)); setTooltip(undefined); }}
                onFocus={event => { setHoveredId(sessionId); showTitle(event.currentTarget); }}
                onBlur={() => { setHoveredId(prev => (prev === sessionId ? undefined : prev)); setTooltip(undefined); }}
                onClick={() => enterSession(sessionId)}
              >
                <span className="new-session-graph-galaxy">
                  <NewSessionIcon mode={node.session.mode === 'design' ? 'design' : 'explore'} size={SESSION_ICON_SIZE} phase={index} active={currentId === sessionId || emphasisId === sessionId} />
                </span>
                <span className="new-session-graph-name-row">
                  <span className="new-session-graph-name">{node.session.title}</span>
                  <SessionIndicatorMark indicator={indicator} title={indicatorTitle} />
                </span>
                {!repeated && <span className="new-session-graph-first" title={first}>{first.slice(0, 160)}</span>}
                <time dateTime={node.session.createdAt} title={`创建时间：${formatTime(node.session.createdAt)}`}>{formatTime(node.session.createdAt)}</time>
              </button>
            );
          })}
        </div>
      </div>

      {tooltip && (
        <div role="tooltip" className="new-session-name-tooltip" style={{ left: tooltip.x, top: tooltip.y, maxWidth: tooltip.width }} data-ai-title-tooltip>
          <span className="new-session-tooltip-title">{tooltip.title}</span>
          {tooltip.subtitle && <span className="new-session-tooltip-sub">{tooltip.subtitle}</span>}
        </div>
      )}
      {menu && (
        <div role="menu" className="new-session-graph-menu" style={{ left: menu.x, top: menu.y }} data-ai-session-menu>
          <button type="button" role="menuitem" data-ai-graph-create onClick={() => { setCreate({ parentId: menu.parentId }); setMenu(undefined); }}>
            {sessions.length ? '创建子会话' : '创建根会话'}
          </button>
          {menu.nodeId && (
            <button type="button" role="menuitem" data-ai-graph-rename onClick={() => { setRenameId(menu.nodeId); setMenu(undefined); }}>
              重命名
            </button>
          )}
        </div>
      )}
    </div>
    {renameSession && <AiRenameSessionDialog key={renameSession.id} session={renameSession} onClose={() => setRenameId(undefined)} />}
    {create && (
      <AiCreateSessionDialog
        key={`${canvasId}:${create.parentId ?? 'root'}`}
        canvasId={canvasId}
        initialParentId={create.parentId}
        onCreated={onSelect ? sessionId => onSelect(canvasId, sessionId) : undefined}
        onClose={() => setCreate(undefined)}
      />
    )}
  </>;
}
