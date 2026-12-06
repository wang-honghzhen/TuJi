import { AUTO_CONTEXT } from '../contextState';
import { digest } from './directGraph';
import { tokenThirds } from '../tokens';
import { contextCapacity } from '../contextCapacity';
import { requestTokens, serializeRequest, type ModelRequest, type ProviderConfig } from './providers';
import { isEligibleRollingSegment, TASK_SUMMARY_INSTRUCTIONS, type TaskSummaryInput, type TaskSummaryUnit } from './taskSummaryEngine';
import { makeRange, rangeBody, rangeMetadata, summarySegments, type SummaryRangePlan } from './taskSummaryRanges';
import { summaryUnitBindings, summaryUnitGuide } from './taskSummaryWindow';
import type { Evidence } from './historyRepresentations';

type GuideEntry = TaskSummaryInput['executionFunctionGuide'][number];
type GroupedRangeBody = Omit<ReturnType<typeof rangeBody>, 'executionFunctionGuide'>;

const groupedInstructions = TASK_SUMMARY_INSTRUCTIONS
  + '\n同一task的ranges共享该task的initialMessage；顶层executionFunctionGuide供本批所有槽位共享。';
const placeholder = 'slot:' + '0'.repeat(24); // All generated slot IDs have this serialized cost.
function request(rules: string, payload: unknown): ModelRequest {
  return { messages: [{ role: 'system', content: rules }, { role: 'user', content: JSON.stringify(payload) }], tools: [] };
}
function groupedPayload(plan: SummaryRangePlan) {
  const guides = new Map<string, GuideEntry>();
  const tasks: Array<{ taskId: string; initialMessage: unknown; ranges: GroupedRangeBody[] }> = [];
  for (const { payload } of plan.ranges) {
    const { taskId, initialMessage, executionFunctionGuide, ...body } = payload;
    for (const item of executionFunctionGuide) if (!guides.has(item.name)) guides.set(item.name, item);
    if (tasks.at(-1)?.taskId !== taskId) tasks.push({ taskId, initialMessage, ranges: [] });
    tasks.at(-1)!.ranges.push(body);
  }
  return { executionFunctionGuide: [...guides.values()], tasks };
}
// The payload is JSON inside a string in the provider's JSON request.
const fragmentCost = (value: unknown) => tokenThirds(JSON.stringify(JSON.stringify(value))) - 2;

/** Pack one flat rolling slot per eligible contiguous task segment in canonical order.
 * If an entire contiguous segment exceeds a small summary model's input capacity,
 * greedily pack the longest fitting eligible prefix so rolling can still progress. */
export function packSummaryRequest(provider: ProviderConfig, rawInputs: Iterable<TaskSummaryInput>, records: Evidence[], remainingInputTokens = Infinity, currentTaskId?: string) {
  const plan: SummaryRangePlan = { ranges: [], retainedUnitIds: [] };
  const inputs: TaskSummaryInput[] = [];
  const capacity = Math.min(contextCapacity(provider).inputCapacity, remainingInputTokens);
  const maxSlots = AUTO_CONTEXT.maxSummarySlots;
  let grouped = tokenThirds(serializeRequest(provider, request(groupedInstructions, { executionFunctionGuide: [], tasks: [] })));
  const guideNames = new Set<string>();
  let guideCount = 0, eligible = false;
  const seenTasks = new Set<string>();
  const summaryItemCost = (u: TaskSummaryUnit) => fragmentCost({ id: u.id, content: u.content });
  const stepItemCost = (u: TaskSummaryUnit) => fragmentCost({ id: u.id, ...(u.stepOrdinal === undefined ? {} : { stepOrdinal: u.stepOrdinal }), content: u.content });
  for (const raw of rawInputs) {
    if (seenTasks.has(raw.taskId)) throw new Error('摘要任务重复');
    seenTasks.add(raw.taskId);
    if (plan.ranges.length >= maxSlots) break;
    const isHistorical = currentTaskId !== undefined && raw.taskId !== currentTaskId;
    const selected: TaskSummaryInput = { ...raw, units: [], referenceCatalog: [], executionFunctionGuide: [] };
    const background = { taskId: raw.taskId, initialMessage: raw.initialMessage };
    const backgroundHash = digest(raw.initialMessage);
    const taskFrame = fragmentCost({ ...background, ranges: [] }) + (inputs.length ? 1 : 0);
    // Measure each unit's escaped body once so prefix backoff stays linear in segment length.
    const summaryPrefix = [0], summaryCountPrefix = [0], stepPrefix = [0], stepCountPrefix = [0];
    function ensurePrefix(end: number) {
      while (summaryPrefix.length <= end) {
        const u = raw.units[summaryPrefix.length - 1];
        const isSum = !!u.summaryId;
        summaryPrefix.push(summaryPrefix[summaryPrefix.length - 1] + (isSum ? summaryItemCost(u) : 0));
        summaryCountPrefix.push(summaryCountPrefix[summaryCountPrefix.length - 1] + (isSum ? 1 : 0));
        stepPrefix.push(stepPrefix[stepPrefix.length - 1] + (isSum ? 0 : stepItemCost(u)));
        stepCountPrefix.push(stepCountPrefix[stepCountPrefix.length - 1] + (isSum ? 0 : 1));
      }
    }
    function sliceBodyCost(start: number, end: number) {
      ensurePrefix(end);
      const sCount = summaryCountPrefix[end] - summaryCountPrefix[start];
      const nCount = stepCountPrefix[end] - stepCountPrefix[start];
      const sCost = sCount ? (summaryPrefix[end] - summaryPrefix[start]) + sCount - 1 : 0;
      const nCost = nCount ? (stepPrefix[end] - stepPrefix[start]) + nCount - 1 : 0;
      return { sCount, nCount, bodyCost: sCost + nCost };
    }
    let taskRanges = 0;
    for (const { from, to } of summarySegments(raw, records)) {
      if (plan.ranges.length >= maxSlots) break;
      if (!isEligibleRollingSegment(raw.units.slice(from, to), isHistorical)) continue;
      eligible = true;
      for (let start = from; start < to;) {
        if (plan.ranges.length >= maxSlots) break;
        if (!isEligibleRollingSegment(raw.units.slice(start, to), isHistorical)) break;
        let packedEnd: number | undefined;
        // Prefer packing the entire contiguous segment into 1 flat rolling slot; only back off
        // when a single huge segment exceeds the summary model's input capacity.
        for (let end = to; end > start; end--) {
          const units = raw.units.slice(start, end);
          if (!isEligibleRollingSegment(units, isHistorical)) continue;
          const { executionFunctionGuide, ...meta } = rangeMetadata(units, placeholder);
          const newGuides = executionFunctionGuide.filter(item => !guideNames.has(item.name));
          let guideDelta = 0;
          for (let index = 0; index < newGuides.length; index++) {
            guideDelta += fragmentCost(newGuides[index]) + (guideCount + index > 0 ? 1 : 0);
          }
          const { sCount, nCount, bodyCost } = sliceBodyCost(start, end);
          const metadata = {
            ...meta,
            ...(sCount ? { previousSummaries: [] } : {}),
            ...(nCount ? { newSteps: [] } : {}),
          };
          const fragment = fragmentCost(metadata) + bodyCost, hasPrior = taskRanges > 0;
          const groupedNext = grouped + guideDelta + fragment + (hasPrior ? 1 : taskFrame);
          if (groupedNext > capacity * 3) continue;
          const range = makeRange(raw, selected.units.length, units, units.reduce((sum, u) => sum + u.weight, 0), backgroundHash);
          plan.ranges.push(range);
          selected.units.push(...units);
          for (const item of newGuides) guideNames.add(item.name);
          guideCount += newGuides.length;
          grouped = groupedNext;
          taskRanges++;
          packedEnd = end;
          break;
        }
        if (packedEnd === undefined) break;
        start = packedEnd;
      }
    }
    if (taskRanges) {
      selected.referenceCatalog = summaryUnitBindings(selected.units);
      selected.executionFunctionGuide = summaryUnitGuide(selected.units);
      inputs.push(selected);
    }
  }
  const wire = request(groupedInstructions, groupedPayload(plan));
  const tokens = requestTokens(provider, wire);
  if (plan.ranges.length && tokens > capacity) throw new Error('摘要请求计量与最终序列化不一致');
  return { inputs, plan, wire, tokens, eligible };
}
