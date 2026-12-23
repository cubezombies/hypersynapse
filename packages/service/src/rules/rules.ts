import { VaultError, ERROR_CODES, type ParamsOf, type Kind } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { MEMORY_SELECT, rowToMemory, requireMemory, setStatus, assertNoSecretInReason } from '../memory/memories.js';
import { isHeld, letGo } from '../wrong/held.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

export function listRules(ctx: Ctx, { status }: ParamsOf<'rules.list'>) {
  const statuses = status ? [status] : ['active', 'proposed'];
  const rows = ctx.db.prepare(`SELECT ${MEMORY_SELECT} FROM memories WHERE kind = 'rule' AND status IN (${statuses.map(() => '?').join(', ')})
    ORDER BY priority IS NULL, priority, created_at, id`).all(...statuses) as any[];
  const motivation = ctx.db.prepare(`SELECT m.id, m.title, m.kind FROM links l JOIN memories m ON m.id = l.to_id
    WHERE l.from_id = ? AND l.type = 'derived_from' ORDER BY l.created_at`);
  return {
    items: rows.map((r) => ({ ...rowToMemory(r), ...(isHeld(ctx.db, r.id) && { heldBack: true as const }), motivatedBy: motivation.all(r.id) as Array<{ id: string; title: string; kind: Kind }> }))
  };
}

function requireProposedRule(ctx: Ctx, id: string) {
  const m = requireMemory(ctx.db, id);
  if (m.kind !== 'rule' || m.status !== 'proposed') {
    throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'only a proposed rule can be approved or rejected', { status: m.status, ...(m.kind !== 'rule' ? { kind: m.kind } : {}) });
  }
  return m;
}

export function approveRule(ctx: Ctx, { id }: { id: string }) {
  return tx(ctx.db, () => {
    requireProposedRule(ctx, id);
    letGo(ctx.db, id);
    return { memory: setStatus(ctx, id, 'active', { actor: 'user', reason: 'approved', event: 'rule_approved', extra: { trust: 'trusted' } }) };
  });
}

export function rejectRule(ctx: Ctx, { id, reason }: ParamsOf<'rules.reject'>) {
  return tx(ctx.db, () => {
    requireProposedRule(ctx, id);
    assertNoSecretInReason(reason);
    return { memory: setStatus(ctx, id, 'archived', { actor: 'user', reason: reason ?? 'rejected', event: 'rule_rejected' }) };
  });
}

export function ruleHandlers(): Handlers {
  return {
    'rules.list': (p, ctx) => listRules(ctx, p),
    'rules.approve': (p, ctx) => approveRule(ctx, p),
    'rules.reject': (p, ctx) => rejectRule(ctx, p)
  };
}
