import type { ModelStep, Task } from './domain';
import { contextCapacity } from './contextCapacity';

export type TaskBudgetReason = 'calls' | 'tokens' | 'time' | 'context_capacity' | 'configuration';
export const RUN_BUDGET_REASONS = ['calls', 'tokens', 'time'] as const;
export function defaultTaskBudget(provider: Parameters<typeof contextCapacity>[0]) {
  return { maxSteps: 24, maxTokens: Math.ceil(24 * (contextCapacity(provider).inputCapacity + provider.maxOutputTokens) / 1000) * 1000,
    maxDurationMs: 30 * 60 * 1000 };
}

export function chargeModelStep(task: Task, step: ModelStep, tokens: number): void {
  if (step.chargedTokens !== undefined) return;
  task.usedTokens += tokens;
  step.chargedTokens = tokens;
}

export function exhaustedTaskBudget(task: Task, at = Date.now()): TaskBudgetReason | undefined {
  if (task.stepCount + (task.memoryCalls ?? 0) >= task.maxSteps) return 'calls';
  if (task.usedTokens >= task.maxTokens) return 'tokens';
  if (task.startedAt && at - Date.parse(task.startedAt) > (task.maxDurationMs ?? 1800000)) return 'time';
  return undefined;
}

/** Ephemeral preflight hint. The model call being prepared is still uncharged.
 * A second call is an estimate because future input and maintenance can grow. */
export function taskBudgetHint(task: Task, requestWithReserve: number, now = Date.now()) {
  const calls = task.maxSteps - task.stepCount - (task.memoryCalls ?? 0);
  const remaining = task.maxTokens - task.usedTokens;
  const time = task.startedAt ? Date.parse(task.startedAt) + (task.maxDurationMs ?? 1800000) - now : Infinity;
  const lowTokens = remaining < requestWithReserve * 2, lowTime = time <= 60000;
  if (calls > 3 && !lowTokens && !lowTime) return;
  if (calls < 1 || remaining < requestWithReserve || time <= 0) return;
  return {
    remainingCallsIncludingThis: calls,
    ...(lowTokens ? {remainingTokens:remaining} : {}),
    ...(lowTime ? {remainingSeconds:Math.ceil(time/1000)} : {}),
    instruction: calls === 1
      ? '这是本轮最后一次调用。写入后需用户继续才能核对回执，勿提前报成功。'
      : lowTokens || lowTime ? '时间或用量可能不足以再看写入回执。优先核对已完成项。'
        : '已扣除记忆整理。写入后预计还可核对回执，请留一次调用收尾。',
  };
}

/** Old budget interactions did not record a reason. Their capacity flag and
 * configuration state still distinguish repairs from spending authorization. */
export function taskBudgetPauseReason(task: Task, configured = true): TaskBudgetReason | undefined {
  const interaction = task.interaction;
  if (interaction?.kind !== 'budget') return undefined;
  const reason = interaction.payload?.budgetReason;
  if (['calls', 'tokens', 'time', 'context_capacity', 'configuration'].includes(String(reason))) return reason as TaskBudgetReason;
  if (interaction.payload?.capacityError) return 'context_capacity';
  if (!configured) return 'configuration';
  // Includes legacy preflight pauses where usedTokens is still below maxTokens.
  return exhaustedTaskBudget(task) ?? 'tokens';
}
