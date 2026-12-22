import type { ParamsOf, ResultOf, MethodName } from '@engram/protocol';
import { VaultProcess, type VaultProcessOptions } from './process.js';

type Call = <M extends MethodName>(method: M, params: ParamsOf<M>) => Promise<ResultOf<M>>;
type Fn<M extends MethodName> = (params: ParamsOf<M>) => Promise<ResultOf<M>>;
type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export interface ModelApi {
  /** Always stored as origin 'model', trust 'untrusted'; a rule becomes a proposal for the user to approve. */
  write(params: Omit<ParamsOf<'memory.write'>, 'origin' | 'trust'>): Promise<ResultOf<'memory.write'>>;
  get: Fn<'memory.get'>;
  list: Fn<'memory.list'>;
  addLink: Fn<'links.add'>;
  recall: Fn<'recall'>;
  feedback: Fn<'recall.feedback'>;
  listRules: Fn<'rules.list'>;
  missingEmbeddings: Fn<'embeddings.missing'>;
  putEmbeddings: Fn<'embeddings.put'>;
}

export interface UserApi {
  hello: Fn<'hello'>;
  write(params: Optional<ParamsOf<'memory.write'>, 'origin' | 'trust'>): Promise<ResultOf<'memory.write'>>;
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
  listRules: Fn<'rules.list'>;
  approveRule: Fn<'rules.approve'>;
  rejectRule: Fn<'rules.reject'>;
  missingEmbeddings: Fn<'embeddings.missing'>;
  putEmbeddings: Fn<'embeddings.put'>;
  listEvents: Fn<'events.list'>;
  graphSnapshot: Fn<'graph.snapshot'>;
  graphExpand: Fn<'graph.expand'>;
  exportVault: Fn<'vault.export'>;
  importVault: Fn<'vault.import'>;
  call: Call;
}

export interface Vault {
  modelApi: ModelApi;
  userApi: UserApi;
  info: ResultOf<'hello'>;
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
    get: bind('memory.get'),
    list: bind('memory.list'),
    addLink: bind('links.add'),
    recall: bind('recall'),
    feedback: bind('recall.feedback'),
    listRules: bind('rules.list'),
    missingEmbeddings: bind('embeddings.missing'),
    putEmbeddings: bind('embeddings.put')
  });

  const userApi: UserApi = Object.freeze({
    hello: bind('hello'),
    write: (p: Parameters<UserApi['write']>[0]) => call('memory.write', { origin: 'user', trust: 'trusted', ...p } as ParamsOf<'memory.write'>),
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
    listRules: bind('rules.list'),
    approveRule: bind('rules.approve'),
    rejectRule: bind('rules.reject'),
    missingEmbeddings: bind('embeddings.missing'),
    putEmbeddings: bind('embeddings.put'),
    listEvents: bind('events.list'),
    graphSnapshot: bind('graph.snapshot'),
    graphExpand: bind('graph.expand'),
    exportVault: bind('vault.export'),
    importVault: bind('vault.import'),
    call
  });

  return {
    modelApi,
    userApi,
    get info() { return proc.info; },
    pid: () => proc.pid(),
    close: () => proc.close()
  };
}
