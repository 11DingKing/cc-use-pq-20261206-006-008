import { canonical, hash, id, object, reject } from '../security/input.js';
import { entries, revision } from '../distribution/protocol.js';

export function readPlan(value) {
  object(value, ['requestId', 'base', 'changes'], 'price plan');
  return {
    requestId: id(value.requestId, 'plan requestId'),
    base: revision(value.base),
    changes: entries(value.changes),
  };
}

export function makePlan(store, activePrices, revision, base, changes) {
  const prices = new Map(activePrices.map((entry) => [entry.sku, entry.cents]));
  for (const { sku, cents } of changes) {
    if (!prices.has(sku)) {
      reject(422, 'unknown_sku', 'price changes must refer to an existing store SKU', { sku });
    }
    prices.set(sku, cents);
  }
  const complete = [...prices].map(([sku, cents]) => ({ sku, cents }));
  const changed = activePrices.filter((entry) => prices.get(entry.sku) !== entry.cents).map(({ sku }) => sku);
  if (base !== null && changed.length === 0) {
    reject(422, 'unchanged_prices', 'the plan must change at least one price');
  }
  return {
    prices: complete,
    changed,
    hash: hash(canonical({ store: store.id, currency: store.currency, revision, base, prices: complete })),
  };
}

export function assignedPrices(plan, terminal) {
  const skuSet = new Set(terminal.skus);
  return plan.prices.filter(({ sku }) => skuSet.has(sku));
}
