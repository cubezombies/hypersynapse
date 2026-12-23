import type { Handlers } from './rpc/dispatch.js';
import { memoryHandlers } from './memory/memories.js';
import { linkHandlers } from './memory/links.js';
import { embeddingHandlers } from './embeddings/embeddings.js';
import { recallHandlers } from './recall/recall.js';
import { wrongHandlers } from './wrong/wrong.js';
import { proofHandlers } from './proof/count.js';
import { answerHandlers } from './answers/answers.js';
import { ruleHandlers } from './rules/rules.js';
import { graphHandlers } from './graph/graph.js';
import { brainHandlers } from './brain/brain.js';
import { catchUpHandlers } from './catchup/catchup.js';
import { listEvents } from './events/events.js';
import { transferHandlers } from './vault/transfer.js';
import { setSettings, settingsHandlers } from './settings/settings.js';
import { sweepHandlers } from './retention/sweep.js';
import { backupHandlers } from './backup/backups.js';
import { healthHandlers } from './health/health.js';
import { housekeepingHandlers } from './housekeeping/housekeeping.js';
import { experienceHandlers } from './learning/experiences.js';
import { lessonHandlers } from './learning/lessons.js';
import { followSettings, reflectionHandlers } from './reflection/tasks.js';
import { consolidateHandlers } from './retention/consolidate.js';

/** Every vault method handler beyond hello/shutdown. */
export function registerHandlers(): Handlers {
  return {
    ...memoryHandlers(),
    ...linkHandlers(),
    ...embeddingHandlers(),
    ...recallHandlers(),
    ...answerHandlers(),
    ...wrongHandlers(),
    ...proofHandlers(),
    ...ruleHandlers(),
    ...graphHandlers(),
    ...brainHandlers(),
    ...catchUpHandlers(),
    'events.list': (p, ctx) => listEvents(ctx, p),
    ...transferHandlers(),
    ...settingsHandlers(),
    'settings.set': (p, ctx) => {
      const result = setSettings(ctx, p);
      followSettings(ctx);
      return result;
    },
    ...sweepHandlers(),
    ...backupHandlers(),
    ...healthHandlers(),
    ...housekeepingHandlers(),
    ...consolidateHandlers(),
    ...lessonHandlers(),
    ...experienceHandlers(),
    ...reflectionHandlers()
  };
}
