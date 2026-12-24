import type { ParamsOf, ResultOf, MethodName } from '@hypersynapse/protocol';
import { runReflection, type Reflection, type ReflectionOptions } from './reflection.js';
import { VaultProcess, type VaultProcessOptions } from './process.js';

type Call = <M extends MethodName>(method: M, params: ParamsOf<M>) => Promise<ResultOf<M>>;
type Fn<M extends MethodName> = (params: ParamsOf<M>) => Promise<ResultOf<M>>;
type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export interface ModelApi {
  /** Always stored as origin 'model', trust 'untrusted'; a rule becomes a proposal for the user to approve. */
  write(params: Omit<ParamsOf<'memory.write'>, 'origin' | 'trust'>): Promise<ResultOf<'memory.write'>>;
  /** One finished task: what it was, what was done and what it taught. Stored as origin 'model', untrusted. */
  recordExperience(params: Omit<ParamsOf<'memory.writeExperience'>, 'origin'>): Promise<ResultOf<'memory.writeExperience'>>;
  get: Fn<'memory.get'>;
  list: Fn<'memory.list'>;
  addLink: Fn<'links.add'>;
  recall: Fn<'recall'>;
  feedback: Fn<'recall.feedback'>;
  /** Say what the model was really given, if that is not what `recall` returned. */
  setGiven: Fn<'recall.given'>;
  listRules: Fn<'rules.list'>;
  missingEmbeddings: Fn<'embeddings.missing'>;
  putEmbeddings: Fn<'embeddings.put'>;
  settings: Fn<'settings.get'>;
  /** Old unused memories the next sweep would archive, grouped for the model to summarise. */
  consolidationCandidates: Fn<'retention.candidates'>;
  /** Store the model's summary (untrusted) and archive the memories it replaces. */
  consolidate: Fn<'retention.consolidate'>;
  /** Reflection by hand, for an app with its own loop. `startReflection` does all of this. */
  nextReflection: Fn<'reflection.next'>;
  answerReflection: Fn<'reflection.answer'>;
  releaseReflection: Fn<'reflection.release'>;
}

export interface UserApi {
  hello: Fn<'hello'>;
  write(params: Optional<ParamsOf<'memory.write'>, 'origin' | 'trust'>): Promise<ResultOf<'memory.write'>>;
  /** The user's own experience: trusted, and so is its lesson. */
  recordExperience(params: Omit<ParamsOf<'memory.writeExperience'>, 'origin'>): Promise<ResultOf<'memory.writeExperience'>>;
  get: Fn<'memory.get'>;
  list: Fn<'memory.list'>;
  revise: Fn<'memory.revise'>;
  history: Fn<'memory.history'>;
  archive: Fn<'memory.archive'>;
  restore: Fn<'memory.restore'>;
  confirm: Fn<'memory.confirm'>;
  delete: Fn<'memory.delete'>;
  addLink: Fn<'links.add'>;
  removeLink: Fn<'links.remove'>;
  listLinks: Fn<'links.list'>;
  recall: Fn<'recall'>;
  feedback: Fn<'recall.feedback'>;
  /** Which memories an answer was given, by the `recallId` of its recall. */
  explainRecall: Fn<'recall.explain'>;
  listRules: Fn<'rules.list'>;
  approveRule: Fn<'rules.approve'>;
  rejectRule: Fn<'rules.reject'>;
  /** Take a lesson out of "Lessons learned"; it can earn its place again. */
  demoteLesson: Fn<'lessons.demote'>;
  /** What happened with a lesson's kind of task before it and since. */
  lessonProof: Fn<'lessons.proof'>;
  learningOverview: Fn<'lessons.overview'>;
  setTaskMatch: Fn<'lessons.setMatch'>;
  keepLesson: Fn<'lessons.keep'>;
  /** Put right how a finished task was recorded: its outcome, or a failure that was none. */
  correctExperience: Fn<'experience.correct'>;
  /** Correct or archive a wrong memory, and hold back what was learned from it. */
  markWrong: Fn<'wrong.mark'>;
  undoWrong: Fn<'wrong.undo'>;
  resolveWrong: Fn<'wrong.resolve'>;
  missingEmbeddings: Fn<'embeddings.missing'>;
  putEmbeddings: Fn<'embeddings.put'>;
  listEvents: Fn<'events.list'>;
  graphSnapshot: Fn<'graph.snapshot'>;
  graphExpand: Fn<'graph.expand'>;
  brainPage: Fn<'brain.page'>;
  brainTitles: Fn<'brain.titles'>;
  brainConnections: Fn<'brain.connections'>;
  brainMatch: Fn<'brain.match'>;
  catchUp: Fn<'catchup.get'>;
  catchUpSeen: Fn<'catchup.seen'>;
  exportVault: Fn<'vault.export'>;
  importVault: Fn<'vault.import'>;
  settings: Fn<'settings.get'>;
  setSettings: Fn<'settings.set'>;
  runHousekeeping: Fn<'housekeeping.run'>;
  housekeepingStatus: Fn<'housekeeping.status'>;
  undoSweep: Fn<'housekeeping.undo'>;
  previewDeletion: Fn<'housekeeping.previewDeletion'>;
  healthStatus: Fn<'health.status'>;
  checkHealth: Fn<'health.check'>;
  dismissRepair: Fn<'health.dismiss'>;
  backupNow: Fn<'backup.now'>;
  listBackups: Fn<'backup.list'>;
  restoreBackup: Fn<'backup.restore'>;
  /** Ends the stretch of reflection that is running, if any. */
  stopReflection: Fn<'reflection.stop'>;
  /** Takes back one result, or a whole session; keeps what the user or use has made their own. */
  undoReflection: Fn<'reflection.undo'>;
  /** Settles a contradiction or a suggested merge. */
  resolveReflection: Fn<'reflection.resolve'>;
  reflectionStatus: Fn<'reflection.status'>;
  call: Call;
}

export interface Vault {
  modelApi: ModelApi;
  userApi: UserApi;
  info: ResultOf<'hello'>;
  /**
   * Let the app's model go over the vault while the user is away. Call `active()` on the result whenever the user does
   * something. Only one can run at a time.
   */
  startReflection(opts: ReflectionOptions): Reflection;
  /** The service's process id (changes after a restart; null while down). */
  pid(): number | null;
  close(): Promise<void>;
}

export type CreateVaultOptions = VaultProcessOptions;

export async function createVault(opts: CreateVaultOptions): Promise<Vault> {
  const proc = new VaultProcess(opts);
  await proc.start();
  const call = ((method: MethodName, params: unknown) => proc.call(method, params)) as Call;
  const bind = <M extends MethodName>(m: M): Fn<M> => (params) => call(m, params);

  // A plain, frozen object holding only model-scope functions: nothing reaches a user method from here,
  // not by property, prototype or a generic call.
  const modelApi: ModelApi = Object.freeze({
    write: (p: Parameters<ModelApi['write']>[0]) => call('memory.write', { ...p, origin: 'model', trust: 'untrusted' } as ParamsOf<'memory.write'>),
    recordExperience: (p: Parameters<ModelApi['recordExperience']>[0]) => call('memory.writeExperience', { ...p, origin: 'model' } as ParamsOf<'memory.writeExperience'>),
    get: bind('memory.get'),
    list: bind('memory.list'),
    addLink: bind('links.add'),
    recall: bind('recall'),
    feedback: bind('recall.feedback'),
    setGiven: bind('recall.given'),
    listRules: bind('rules.list'),
    missingEmbeddings: bind('embeddings.missing'),
    putEmbeddings: bind('embeddings.put'),
    settings: bind('settings.get'),
    consolidationCandidates: bind('retention.candidates'),
    consolidate: bind('retention.consolidate'),
    nextReflection: bind('reflection.next'),
    answerReflection: bind('reflection.answer'),
    releaseReflection: bind('reflection.release')
  });

  const userApi: UserApi = Object.freeze({
    hello: bind('hello'),
    write: (p: Parameters<UserApi['write']>[0]) => call('memory.write', { origin: 'user', trust: 'trusted', ...p } as ParamsOf<'memory.write'>),
    recordExperience: (p: Parameters<UserApi['recordExperience']>[0]) => call('memory.writeExperience', { ...p, origin: 'user' } as ParamsOf<'memory.writeExperience'>),
    get: bind('memory.get'),
    list: bind('memory.list'),
    revise: bind('memory.revise'),
    history: bind('memory.history'),
    archive: bind('memory.archive'),
    restore: bind('memory.restore'),
    confirm: bind('memory.confirm'),
    delete: bind('memory.delete'),
    addLink: bind('links.add'),
    removeLink: bind('links.remove'),
    listLinks: bind('links.list'),
    recall: bind('recall'),
    feedback: bind('recall.feedback'),
    explainRecall: bind('recall.explain'),
    listRules: bind('rules.list'),
    approveRule: bind('rules.approve'),
    rejectRule: bind('rules.reject'),
    demoteLesson: bind('lessons.demote'),
    lessonProof: bind('lessons.proof'),
    learningOverview: bind('lessons.overview'),
    setTaskMatch: bind('lessons.setMatch'),
    keepLesson: bind('lessons.keep'),
    correctExperience: bind('experience.correct'),
    markWrong: bind('wrong.mark'),
    undoWrong: bind('wrong.undo'),
    resolveWrong: bind('wrong.resolve'),
    missingEmbeddings: bind('embeddings.missing'),
    putEmbeddings: bind('embeddings.put'),
    listEvents: bind('events.list'),
    graphSnapshot: bind('graph.snapshot'),
    graphExpand: bind('graph.expand'),
    brainPage: bind('brain.page'),
    brainTitles: bind('brain.titles'),
    brainConnections: bind('brain.connections'),
    brainMatch: bind('brain.match'),
    catchUp: bind('catchup.get'),
    catchUpSeen: bind('catchup.seen'),
    exportVault: bind('vault.export'),
    importVault: bind('vault.import'),
    settings: bind('settings.get'),
    setSettings: bind('settings.set'),
    runHousekeeping: bind('housekeeping.run'),
    housekeepingStatus: bind('housekeeping.status'),
    undoSweep: bind('housekeeping.undo'),
    previewDeletion: bind('housekeeping.previewDeletion'),
    healthStatus: bind('health.status'),
    checkHealth: bind('health.check'),
    dismissRepair: bind('health.dismiss'),
    backupNow: bind('backup.now'),
    listBackups: bind('backup.list'),
    restoreBackup: bind('backup.restore'),
    stopReflection: bind('reflection.stop'),
    undoReflection: bind('reflection.undo'),
    resolveReflection: bind('reflection.resolve'),
    reflectionStatus: bind('reflection.status'),
    call
  });

  let reflection: Reflection | null = null;
  return {
    modelApi,
    userApi,
    get info() { return proc.info; },
    pid: () => proc.pid(),
    startReflection(options) {
      if (reflection) throw new Error('reflection is already running: stop() it first');
      reflection = runReflection({
        settings: () => modelApi.settings({}),
        next: modelApi.nextReflection,
        answer: modelApi.answerReflection,
        release: modelApi.releaseReflection,
        status: () => userApi.reflectionStatus({})
      }, options, { onStop: () => { reflection = null; } });
      return reflection;
    },
    async close() {
      await reflection?.stop();
      await proc.close();
    }
  };
}
