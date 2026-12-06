import { assignedPrices, makePlan, readPlan } from '../catalog/plans.js';
import { canonical, digest, id, object, reject } from '../security/input.js';
import { instructionHash, issueInstruction, MAX_REVISION } from './protocol.js';

function scope(store, terminal, release) {
  return { v: 1, store: store.id, terminal: terminal.id, revision: release.revision, releaseHash: release.digest };
}

function savePackets(ledger, issuer, store, release) {
  const plan = JSON.parse(release.plan);
  for (const terminal of store.terminals.values()) {
    const body = { ...scope(store, terminal, release), kind: 'prepare',
      currency: store.currency, entries: assignedPrices(plan, terminal) };
    ledger.addFrame(store.id, release.revision, terminal.id, body.kind, instructionHash(body), issueInstruction(issuer, body));
  }
}

function authorizeSwitches(ledger, issuer, store, release) {
  for (const terminal of store.terminals.values()) {
    const prepared = ledger.frame(store.id, release.revision, terminal.id, 'prepare');
    const body = { ...scope(store, terminal, release), kind: 'switch', prepareHash: prepared.digest };
    ledger.addFrame(store.id, release.revision, terminal.id, 'switch', instructionHash(body), issueInstruction(issuer, body));
  }
}

export function initializeStore(ledger, issuer, store, now) {
  ledger.write(() => {
    if (ledger.head(store.id)) return;
    ledger.createStore(store);
    const plan = makePlan(store, [...store.prices.values()], 0, null, []);
    const initial = ledger.insertRelease(store.id, {
      number: 0, base: null, state: 'active', requestId: null, actor: 'bootstrap', input: {}, plan,
    });
    savePackets(ledger, issuer, store, initial);
    authorizeSwitches(ledger, issuer, store, initial);
    ledger.audit(store.id, 'bootstrap', 'store_initialized', { revision: 0, digest: plan.hash }, now);
  });
}

export function releaseView(ledger, store, row) {
  const plan = JSON.parse(row.plan);
  const prepared = ledger.preparedTerminals(store.id, row.revision);
  const waiting = [...store.terminals.keys()].filter((terminal) => !prepared.includes(terminal)).sort();
  return {
    revision: row.revision,
    base: row.base,
    state: row.state,
    releaseHash: row.digest,
    changed: plan.changed,
    prices: plan.prices,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    decision: row.decision,
    prepared,
    waiting,
  };
}

export function propose(ledger, issuer, store, actor, body, now) {
  const input = readPlan(body);
  return ledger.write(() => {
    const previous = ledger.request(store.id, input.requestId);
    if (previous) {
      if (previous.requested_by !== actor.id || canonical(JSON.parse(previous.input)) !== canonical(input)) {
        reject(409, 'plan_request_conflict', 'the request ID already belongs to a different plan');
      }
      return { repeated: true, release: releaseView(ledger, store, previous) };
    }
    const head = ledger.head(store.id);
    if (head.active !== input.base) reject(409, 'base_changed', 'plan is based on a stale active release', { active: head.active });
    if (head.pending !== null) reject(409, 'pending_exists', 'the store already has a release being prepared', { pending: head.pending });
    if (head.highest === MAX_REVISION) reject(409, 'versions_exhausted', 'the stream of release numbers is exhausted');
    const number = head.highest + 1;
    const previousPlan = JSON.parse(ledger.release(store.id, head.active).plan);
    const plan = makePlan(store, previousPlan.prices, number, input.base, input.changes);
    const release = ledger.insertRelease(store.id, {
      number, base: input.base, state: 'staging', requestId: input.requestId, actor: actor.id, input, plan,
    });
    ledger.planRelease(store.id, number);
    savePackets(ledger, issuer, store, release);
    ledger.audit(store.id, actor.id, 'release_proposed', { revision: number, base: input.base, digest: plan.hash }, now);
    return { repeated: false, release: releaseView(ledger, store, release) };
  });
}

export function control(ledger, issuer, store, actor, number, action, body, now) {
  object(body, ['requestId', 'releaseHash'], 'release decision');
  const requestId = id(body.requestId, 'decision requestId');
  const releaseHash = digest(body.releaseHash, 'decision releaseHash');
  return ledger.write(() => {
    const head = ledger.head(store.id);
    const release = ledger.release(store.id, number);
    if (!release) reject(404, 'release_unknown', 'release does not exist');
    if (release.digest !== releaseHash) reject(409, 'release_hash_changed', 'decision must name the exact release hash');
    if (release.decision) {
      if (release.decision !== action || release.decision_id !== requestId || release.decided_by !== actor.id) {
        reject(409, 'decision_final', 'release decision already recorded');
      }
      return { repeated: true, release: releaseView(ledger, store, release) };
    }
    if (head.pending !== number || release.state !== 'staging' || release.base !== head.active) {
      reject(409, 'release_not_pending', 'only the store pending release can be decided');
    }
    if (action === 'activate') {
      const { waiting } = releaseView(ledger, store, release);
      if (waiting.length) reject(409, 'terminals_not_prepared', 'some terminals lack current preparation evidence', { waiting });
      authorizeSwitches(ledger, issuer, store, release);
      ledger.markActive(store.id, number, head.active);
    } else {
      ledger.markAborted(store.id, number);
    }
    ledger.decision(store.id, number, action, requestId, actor.id);
    ledger.audit(store.id, actor.id, action === 'activate' ? 'release_authorized' : 'release_aborted', {
      revision: number, digest: releaseHash,
    }, now);
    return { repeated: false, release: releaseView(ledger, store, ledger.release(store.id, number)) };
  });
}

export function outbox(ledger, store, terminal) {
  const head = ledger.head(store.id);
  const current = ['prepare', 'switch'].map((kind) => JSON.parse(ledger.frame(store.id, head.active, terminal.id, kind).packet));
  const pending = head.pending === null
    ? null : JSON.parse(ledger.frame(store.id, head.pending, terminal.id, 'prepare').packet);
  return { active: head.active, pending: head.pending, current, next: pending };
}
