import type { AppSnapshot, ContextManifest, Task } from '../domain';
import { AUTO_CONTEXT } from '../contextState';
import { contextCapacity } from '../contextCapacity';
import { officialOpenAI } from '../webAccess';
import { digest } from './directGraph';
import { inheritedReadScope } from './inheritedReadScope';
import { allEvidence, coverageContains, protectedCurrentSteps, summaryArchive, type Evidence } from './historyRepresentations';
import { previewReceipts } from './readVisibility';
import { previewWriteReceipts } from './writeReceipts';
import { promptRouteSignature } from './promptPrefix';
import { requestTokens, type ModelRequest, type ProviderConfig, type ToolDefinition } from './providers';
import { isEligibleRollingSegment, taskSummaryUnits, type TaskSummaryInput } from './taskSummaryEngine';
import { makeRange, summarySegments, type SummaryRangePlan } from './taskSummaryRanges';
import { summaryUnitBindings } from './taskSummaryWindow';
import { isWebTool } from './webTools';

export interface PrefixForkContext {
  tools: ToolDefinition[];
  promptCacheKey: string;
  encode: (value: string) => string;
}

export interface PrefixForkSummaryPlan {
  inputs: TaskSummaryInput[];
  plan: SummaryRangePlan;
  wire: ModelRequest;
  tokens: number;
  provider: ProviderConfig;
  validationState: AppSnapshot;
  rangeRecords: Evidence[];
  cutEntryIndex: number;
  cutMessageCount: number;
}

const FORK_SUMMARY_RULES = [
  '【系统上下文整理指令 — 禁止调用任何工具】',
  '请仅依据上文对应任务与定位范围内的历史内容，为下列每个槽位（rangeId）生成一条扁平滚动摘要，直接输出纯 JSON：{"summaries":[{"rangeId":"输入的范围ID","summary":"摘要正文"}]}。',
  '严格要求：',
  '1. 禁止调用任何工具，不输出 taskId 或 unitIds，不编造 rangeId，不输出隐藏推理；没有有用摘要可返回空数组。',
  '2. 每个 rangeId 只总结其指定 taskId 与定位范围（previousSummaryIds / recordRange / coveredNewStepOrdinals）内的内容，严禁混入其他任务或同任务其他分段槽位的事实；前文中的系统规则、user_requirements、work_note、directory、directory_cache、canvas_refresh、attachmentCatalog、attachmentBody 属于系统独立保留视图，不要把它们抄进任务摘要。',
  '3. 若槽位标记 hasPreviousSummary=true，需将前文 previousSummaryIds 对应旧摘要的核心结论与 recordRange/coveredNewStepOrdinals 对应后续新增步骤滚动合并为一条连贯摘要，淘汰已被推翻的试探过程，保留最终结论、已提交改动、修改原因、否定条件、关键数字、targetGroups 有序引用组与未决问题。',
  '4. 优先从用户消息、任务笔记（task_progress）、AI 讲解/结论、写操作结果与回退记录、以及未回执化的读取正文提炼实质信息；工具参数不是成功证明，回执与摘要不证明当前版本。',
  '5. 引用对象或分页入口必须严格复制对应槽位 referenceCatalog 提供的 marker（[[ref:key]]，可按 displayRef 对应上文短引用），不得编造 ID 或引用键，也不得把渲染标记 〔n1〕 当作引用键原样照抄。',
  '6. 篇幅按覆盖步骤数量与信息密度自适应：简单短任务约 150～300 字，复杂长任务可至 500～900 字。',
].join('\n');

/**
 * Attempt to build a cache-preserving Prefix-Sliced Fork summary request directly on top of
 * `before.messages[0..cutMessageCount]` (keeping identical `tools`, `thinkingEffort`,
 * `promptCacheKey`, and attached `privateContinuations`, while physically slicing off the
 * protected recent 5 steps, unsubmitted taskNoticeBatch, and trailing versionNotices).
 *
 * Returns `undefined` whenever preconditions fail (independent summary model, overflow,
 * mid-task hard-protected split, missing image loader, incomplete tool group, or missing
 * evidence in `before`), letting the caller cleanly fall back to the independent slim path.
 */
export function planPrefixForkSummary(options: {
  state: AppSnapshot;
  task: Task;
  before: ContextManifest;
  selection: string[];
  attemptedMaterial: ReadonlySet<string>;
  provider: ProviderConfig;
  remainingInputTokens: number;
  forkContext?: PrefixForkContext;
  hasImageResolver: boolean;
}): PrefixForkSummaryPlan | undefined {
  const { state, task, before, selection, attemptedMaterial, provider, remainingInputTokens, forkContext, hasImageResolver } = options;
  if (!forkContext || before.error || !before.stageDraft?.entries.length || !before.prefixEntryEnds?.length) return;
  const stage = before.stageDraft;
  if (stage.entries.length !== before.prefixEntryEnds.length) return;
  if (stage.toolsSignature !== digest(forkContext.tools) || stage.routeSignature !== promptRouteSignature(provider)) return;
  if (forkContext.tools.filter(tool => isWebTool(tool.name)).length !== (state.webCapabilityAvailable === true ? 2 : 0)) return;

  // Match the exact visibility state that produced `before` (including any append-time preview receipts).
  let beforeState = inheritedReadScope(state, task);
  if (stage.retentionDraft?.receiptIds.length) beforeState = previewReceipts(beforeState, stage.retentionDraft.receiptIds, new Set(stage.retentionDraft.referenceReceiptIds));
  beforeState = previewWriteReceipts(beforeState, stage.retentionDraft?.writeReceiptIds ?? []);
  const rangeRecords = allEvidence(beforeState, task);

  const plan: SummaryRangePlan = { ranges: [], retainedUnitIds: [] };
  const inputs: TaskSummaryInput[] = [];
  const maxSlots = AUTO_CONTEXT.maxSummarySlots;
  const selectedTasks = [...new Set(selection)];

  for (const taskId of selectedTasks) {
    if (plan.ranges.length >= maxSlots) break;
    const raw = taskSummaryUnits(beforeState, task, taskId);
    const sig = digest(raw.units.map(u => [u.id, u.coverage]));
    if (attemptedMaterial.has(sig)) continue;
    const isHistorical = taskId !== task.id;
    const segments = summarySegments(raw, rangeRecords)
      .filter(({ from, to }) => isEligibleRollingSegment(raw.units.slice(from, to), isHistorical));
    if (!segments.length) continue;
    // Current task must form a single contiguous prefix segment (no mid-task hard-protected split).
    if (!isHistorical && segments.length > 1) return;
    const selected: TaskSummaryInput = { ...raw, units: [], referenceCatalog: [], executionFunctionGuide: [] };
    const backgroundHash = digest(raw.initialMessage);
    for (const { from, to } of segments) {
      if (plan.ranges.length >= maxSlots) break;
      const units = raw.units.slice(from, to);
      const range = makeRange(raw, selected.units.length, units, units.reduce((sum, u) => sum + u.weight, 0), backgroundHash);
      plan.ranges.push(range);
      selected.units.push(...units);
    }
    if (selected.units.length) {
      selected.referenceCatalog = summaryUnitBindings(selected.units);
      inputs.push(selected);
    }
  }
  if (!plan.ranges.length || !inputs.length) return;

  // Verify exact per-unit presence, summary ID/version, full span coverage, and
  // representation consistency in `before.stageDraft.entries` before slicing.
  // Any mismatch (e.g. a new root saved in DB while append-mode `before` still holds
  // raw records, or a receipt/body representation drift) fails closed to independent summary.
  const entries = stage.entries;
  const archive = summaryArchive(beforeState, task);
  const summaryEntryIndex = new Map<string, number>();
  const nonSummaryEntriesByRecord = new Map<string, Array<{ index: number; entry: typeof entries[number] }>>();
  const summaryEntriesByRecord = new Map<string, number[]>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.representation === 'summary') {
      summaryEntryIndex.set(entry.id, i);
      for (const span of entry.coverage) {
        const list = summaryEntriesByRecord.get(span.recordId) ?? [];
        list.push(i);
        summaryEntriesByRecord.set(span.recordId, list);
      }
    } else {
      for (const span of entry.coverage) {
        const list = nonSummaryEntriesByRecord.get(span.recordId) ?? [];
        if (!list.some(item => item.index === i)) list.push({ index: i, entry });
        nonSummaryEntriesByRecord.set(span.recordId, list);
      }
    }
  }
  let cutEntryIndex = -1;
  for (const range of plan.ranges) {
    const input = inputs.find(i => i.taskId === range.taskId)!;
    const units = input.units.slice(range.start, range.end);
    for (const unit of units) {
      if (unit.summaryId) {
        const prior = archive.find(s => s.id === unit.summaryId);
        if (!prior) return;
        const idx = summaryEntryIndex.get(`summary:${prior.id}:${prior.version}`);
        if (idx === undefined) return;
        const entry = entries[idx];
        if (!coverageContains(entry.coverage, unit.coverage) || !coverageContains(unit.coverage, entry.coverage)) return;
        if (idx > cutEntryIndex) cutEntryIndex = idx;
      } else {
        for (const span of unit.coverage) {
          if (summaryEntriesByRecord.has(span.recordId)) return;
          const record = unit.records.find(r => r.id === span.recordId && r.version === span.version);
          if (!record) return;
          const matches = (nonSummaryEntriesByRecord.get(span.recordId) ?? []).filter(({ entry }) =>
            entry.coverage.some(c => c.recordId === span.recordId && c.version === span.version));
          if (!matches.length) return;
          const matchedSpans = matches.flatMap(({ entry }) => entry.coverage.filter(c => c.recordId === span.recordId && c.version === span.version));
          if (!coverageContains(matchedSpans, [span])) return;
          const expectedRep = record.representation === 'receipt' ? 'receipt' : 'body';
          for (const { index, entry } of matches) {
            if (entry.id.startsWith('history:') || entry.id.startsWith('record:')) {
              if ((entry.representation ?? 'body') !== expectedRep) return;
            } else if (entry.id.startsWith('step:')) {
              if (record.readData) {
                const entryIsReceipt = Boolean(entry.receiptCallIds?.includes(record.id));
                if (expectedRep === 'receipt' ? !entryIsReceipt : entryIsReceipt) return;
              } else if (record.representation === 'receipt' && entry.messages.some(m => m.toolCalls?.length)) {
                return;
              }
            }
            if (index > cutEntryIndex) cutEntryIndex = index;
          }
        }
      }
    }
  }
  if (cutEntryIndex < 0) return;

  // Physical exclusion checks: never include protected recent steps, unsubmitted taskNoticeBatch,
  // or (when compacting historical-only) the current task's scope/messages in the sliced prefix.
  const includesCurrent = inputs.some(i => i.taskId === task.id);
  const currentScopeIdx = entries.findIndex(e => e.id === `scope:${task.id}`);
  if (!includesCurrent && currentScopeIdx >= 0 && cutEntryIndex >= currentScopeIdx) return;

  const protectedSteps = protectedCurrentSteps(beforeState, task);
  const newNoticeIds = new Set(stage.taskNoticeBatch?.notices.map(n => n.id) ?? []);
  for (let i = 0; i <= cutEntryIndex; i++) {
    const entry = entries[i];
    if (entry.stepId && protectedSteps.has(entry.stepId)) return;
    if (entry.noticeId && newNoticeIds.has(entry.noticeId)) return;
  }

  // Slice at an image-aware stable boundary, excluding the per-turn networking instruction.
  const layout = before.prefixEntryEnds[cutEntryIndex];
  const stableCount = before.contextMetrics?.stableMessageCount ?? before.messages.length;
  if (!layout || layout.entryId !== entries[cutEntryIndex].id || layout.pendingCalls !== 0
    || layout.endIndex <= 0 || layout.endIndex > stableCount || layout.endIndex > before.messages.length) return;

  const cutMessages = before.messages.slice(0, layout.endIndex);
  if (cutMessages.some(m => m.images?.length) && !hasImageResolver) return;

  const encode = forkContext.encode;
  const slots = plan.ranges.map(range => {
    const input = inputs.find(i => i.taskId === range.taskId)!;
    const units = input.units.slice(range.start, range.end);
    const ordinals = [...new Set(units.flatMap(u => u.stepOrdinal === undefined ? [] : [u.stepOrdinal]))].sort((a, b) => a - b);
    const previousSummaryIds = units.flatMap(u => u.summaryId ? [encode(u.summaryId)] : []);
    const newRecordIds = [...new Set(units.flatMap(u => u.summaryId ? [] : u.coverage.map(c => encode(c.recordId))))];
    const referenceCatalog = range.payload.referenceCatalog.map(b => ({
      marker: `[[ref:${b.key}]]`,
      displayRef: encode(b.id),
      kind: b.kind,
      ...(b.fieldRead ? {
        fieldRead: {
          recordId: encode(b.fieldRead.recordId),
          field: b.fieldRead.field,
          ...(b.fieldRead.start === undefined ? {} : { start: b.fieldRead.start, end: b.fieldRead.end }),
        },
      } : {}),
    }));
    return {
      rangeId: range.rangeId,
      taskId: encode(range.taskId),
      scope: range.taskId === task.id ? 'current_task_prefix_up_to_here' : 'historical_task',
      initialRequestHint: String(range.payload.initialMessage ?? '').slice(0, 120),
      ...(ordinals.length ? { coveredNewStepOrdinals: ordinals } : {}),
      hasPreviousSummary: previousSummaryIds.length > 0,
      ...(previousSummaryIds.length ? { previousSummaryIds } : {}),
      ...(newRecordIds.length ? {
        recordRange: {
          firstRecordId: newRecordIds[0],
          lastRecordId: newRecordIds[newRecordIds.length - 1],
          count: newRecordIds.length,
          ...(newRecordIds.length <= 32 ? { recordIds: newRecordIds } : {}),
        },
      } : {}),
      referenceCatalog,
      ...(range.payload.fieldCitationInstruction ? { fieldCitationInstruction: range.payload.fieldCitationInstruction } : {}),
    };
  });

  const tailContent = `${FORK_SUMMARY_RULES}\n\n${JSON.stringify({ slots })}`;
  const wire: ModelRequest = {
    messages: [...cutMessages, { role: 'user', content: tailContent }] as ModelRequest['messages'],
    tools: forkContext.tools,
    promptCacheKey: forkContext.promptCacheKey,
    ...(officialOpenAI(provider) && forkContext.tools.length ? { toolChoice: 'none' as const } : {}),
  };

  const capacity = Math.min(contextCapacity(provider).inputCapacity, remainingInputTokens);
  const tokens = requestTokens(provider, wire);
  if (tokens > capacity) return;

  return {
    inputs,
    plan,
    wire,
    tokens,
    provider,
    validationState: beforeState,
    rangeRecords,
    cutEntryIndex,
    cutMessageCount: layout.endIndex,
  };
}
