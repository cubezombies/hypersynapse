import { formatForPrompt, type RecallResult } from '@hypersynapse/client';
import { VaultError } from '@hypersynapse/protocol';
import type { HubClient } from './hubClient.js';
import type { Project } from './projects.js';
import { EVERYWHERE } from './vaults.js';

/** Of the room for memories, this much is the project's. */
const PROJECT_SHARE = 0.75;

export interface Gathered {
  project: Project;
  /** Ready for the model; empty when nothing fits. */
  text: string;
  /** Names the record of what was given, for each vault asked. */
  recalls: Array<{ vault: string; recallId: string }>;
  lessons: number;
}

/** What fits a request, from the project's vault and the one for everywhere. */
export async function gather(hub: Pick<HubClient, 'of' | 'project'>, folder: string, query: string, tokenBudget = 1500): Promise<Gathered> {
  const project = await hub.project(folder);
  if (project.excluded) return { project, text: '', recalls: [], lessons: 0 };
  const ask = (vault: string, share: number) => hub.of(vault).call('recall', { query, tokenBudget: Math.floor(tokenBudget * share) });
  const [mine, every] = await Promise.all([ask(project.id, PROJECT_SHARE), ask(EVERYWHERE, 1 - PROJECT_SHARE)]);
  const both: RecallResult = {
    ...mine,
    rules: [...every.rules, ...mine.rules],
    lessons: [...(mine.lessons ?? []), ...(every.lessons ?? [])],
    memories: [...mine.memories, ...every.memories]
  };
  const recalls = [{ vault: project.id, recallId: mine.recallId }, { vault: EVERYWHERE, recallId: every.recallId }]
    .filter((r): r is { vault: string; recallId: string } => !!r.recallId);
  return { project, text: formatForPrompt(both), recalls, lessons: both.lessons!.length };
}

/** An error in words that help the model or the user, without inner detail. */
export const inWords = (error: unknown): string => (error instanceof VaultError && (error.data as { reason?: string } | undefined)?.reason !== 'no hub'
  ? error.message
  : 'The memory is not available right now. Go on without it.');
