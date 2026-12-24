import type { MethodName, ParamsOf, ResultOf } from '@hypersynapse/protocol';

/** One of the host's vaults. `fixed`: it can be neither renamed nor left out. */
export interface Vault { id: string; name: string; leftOut?: boolean; fixed?: boolean }

declare global {
  interface Window {
    vaultCall?: (method: string, params: unknown) => Promise<unknown>;
    /** For a host with several vaults: which there are, and which one `vaultCall` reaches. Without it the window shows one vault. */
    vaultHost?: {
      (method: 'vaults', params: object): Promise<{ current: string; items: Vault[] }>;
      (method: 'choose', params: { id: string }): Promise<unknown>;
      (method: 'change', params: { id: string; name?: string; leftOut?: boolean }): Promise<unknown>;
    };
  }
}

export const hasBridge = (): boolean => typeof window.vaultCall === 'function';

function call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
  if (!hasBridge()) return Promise.reject(new Error('no HyperSynapse bridge'));
  return window.vaultCall!(method, params) as Promise<ResultOf<M>>;
}

const fn = <M extends MethodName>(m: M) => (params: ParamsOf<M>) => call(m, params);

/** One function per protocol method, each going through window.vaultCall (backed by the host's userApi). */
export const api = {
  hello: fn('hello'),
  write: fn('memory.write'),
  get: fn('memory.get'),
  list: fn('memory.list'),
  revise: fn('memory.revise'),
  history: fn('memory.history'),
  archive: fn('memory.archive'),
  restore: fn('memory.restore'),
  confirm: fn('memory.confirm'),
  delete: fn('memory.delete'),
  addLink: fn('links.add'),
  removeLink: fn('links.remove'),
  listLinks: fn('links.list'),
  recall: fn('recall'),
  feedback: fn('recall.feedback'),
  explainRecall: fn('recall.explain'),
  listRules: fn('rules.list'),
  approveRule: fn('rules.approve'),
  rejectRule: fn('rules.reject'),
  demoteLesson: fn('lessons.demote'),
  lessonProof: fn('lessons.proof'),
  learningOverview: fn('lessons.overview'),
  setTaskMatch: fn('lessons.setMatch'),
  keepLesson: fn('lessons.keep'),
  correctExperience: fn('experience.correct'),
  markWrong: fn('wrong.mark'),
  undoWrong: fn('wrong.undo'),
  resolveWrong: fn('wrong.resolve'),
  listEvents: fn('events.list'),
  graphSnapshot: fn('graph.snapshot'),
  graphExpand: fn('graph.expand'),
  brainPage: fn('brain.page'),
  brainTitles: fn('brain.titles'),
  brainConnections: fn('brain.connections'),
  brainMatch: fn('brain.match'),
  catchUp: fn('catchup.get'),
  catchUpSeen: fn('catchup.seen'),
  reflectionStatus: fn('reflection.status'),
  stopReflection: fn('reflection.stop'),
  undoReflection: fn('reflection.undo'),
  resolveReflection: fn('reflection.resolve'),
  exportVault: fn('vault.export'),
  importVault: fn('vault.import'),
  settings: fn('settings.get'),
  setSettings: fn('settings.set'),
  runHousekeeping: fn('housekeeping.run'),
  housekeepingStatus: fn('housekeeping.status'),
  undoSweep: fn('housekeeping.undo'),
  previewDeletion: fn('housekeeping.previewDeletion'),
  healthStatus: fn('health.status'),
  checkHealth: fn('health.check'),
  dismissRepair: fn('health.dismiss'),
  backupNow: fn('backup.now'),
  listBackups: fn('backup.list'),
  restoreBackup: fn('backup.restore')
};
