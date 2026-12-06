import { DatabaseSync } from 'node:sqlite';
import { reject } from '../security/input.js';
import { SCHEMA } from './schema.js';

function json(value) {
  return JSON.stringify(value);
}

export class Ledger {
  #db;
  #statements = new Map();

  constructor(path, registry) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      this.write(() => {
        const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
        if (version === 0) {
          const existing = this.#db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
          if (existing) throw new Error('database is not an empty shelf-price ledger');
          this.#db.exec(SCHEMA);
          this.statement('INSERT INTO identity VALUES(1, ?)').run(registry);
          this.#db.exec('PRAGMA user_version=1');
        } else if (version !== 1 || this.statement('SELECT registry FROM identity WHERE singleton=1').get()?.registry !== registry) {
          throw new Error('ledger version or registry differs from its startup configuration');
        }
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
    this.#statements.clear();
  }

  statement(sql) {
    if (!this.#statements.has(sql)) this.#statements.set(sql, this.#db.prepare(sql));
    return this.#statements.get(sql);
  }

  #transaction(start, work) {
    let began = false;
    try {
      this.#db.exec(start);
      began = true;
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (began) this.#db.exec('ROLLBACK');
      if ((error.errcode & 255) === 5) reject(503, 'ledger_busy', 'retry the same action');
      throw error;
    }
  }

  read(work) {
    return this.#transaction('BEGIN', work);
  }

  write(work) {
    return this.#transaction('BEGIN IMMEDIATE', work);
  }

  createStore(store) {
    this.statement('INSERT INTO stores(id,active,highest) VALUES(?,0,0)').run(store.id);
    const insert = this.statement('INSERT INTO terminal_state(store,terminal) VALUES(?,?)');
    for (const terminal of store.terminals.keys()) insert.run(store.id, terminal);
  }

  head(store) {
    return this.statement('SELECT active,pending,highest FROM stores WHERE id=?').get(store);
  }

  planRelease(store, number) {
    this.statement('UPDATE stores SET highest=?, pending=? WHERE id=?').run(number, number, store);
  }

  markActive(store, target, old) {
    this.statement("UPDATE releases SET state='retired' WHERE store=? AND revision=?").run(store, old);
    this.statement("UPDATE releases SET state='active' WHERE store=? AND revision=?").run(store, target);
    this.statement('UPDATE stores SET active=?, pending=NULL WHERE id=?').run(target, store);
  }

  markAborted(store, target) {
    this.statement("UPDATE releases SET state='aborted' WHERE store=? AND revision=?").run(store, target);
    this.statement('UPDATE stores SET pending=NULL WHERE id=?').run(store);
  }

  insertRelease(store, release) {
    const { number, base, state, requestId, actor, input, plan } = release;
    this.statement(`
      INSERT INTO releases(store,revision,base,state,request_id,requested_by,input,plan,digest)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(store, number, base, state, requestId, actor, json(input), json(plan), plan.hash);
    return this.release(store, number);
  }

  release(store, number) {
    return this.statement('SELECT * FROM releases WHERE store=? AND revision=?').get(store, number);
  }

  request(store, requestId) {
    return this.statement('SELECT * FROM releases WHERE store=? AND request_id=?').get(store, requestId);
  }

  decision(store, number, action, requestId, actor) {
    this.statement('UPDATE releases SET decision=?,decision_id=?,decided_by=? WHERE store=? AND revision=?')
      .run(action, requestId, actor, store, number);
  }

  releasesAfter(store, cursor, size) {
    return this.statement('SELECT * FROM releases WHERE store=? AND revision>? ORDER BY revision LIMIT ?')
      .all(store, cursor, size);
  }

  frame(store, number, terminal, kind) {
    return this.statement('SELECT digest,packet FROM frames WHERE store=? AND revision=? AND terminal=? AND kind=?')
      .get(store, number, terminal, kind);
  }

  addFrame(store, number, terminal, kind, digest, packet) {
    this.statement('INSERT INTO frames VALUES(?,?,?,?,?,?)').run(store, number, terminal, kind, digest, json(packet));
  }

  terminal(store, terminal) {
    return this.statement('SELECT last_seq,shown_revision,shown_seq,fault_seq FROM terminal_state WHERE store=? AND terminal=?')
      .get(store, terminal);
  }

  receipt(store, terminal, sequence) {
    return this.statement('SELECT digest,kind,revision FROM receipts WHERE store=? AND terminal=? AND seq=?')
      .get(store, terminal, sequence);
  }

  receiptPacket(store, terminal, sequence) {
    return this.statement('SELECT digest,packet FROM receipts WHERE store=? AND terminal=? AND seq=?')
      .get(store, terminal, sequence);
  }

  latestPreparation(store, number, terminal) {
    return this.statement(`
      SELECT MAX(seq) AS seq FROM receipts WHERE store=? AND revision=? AND terminal=? AND kind='prepared'
    `).get(store, number, terminal).seq ?? 0;
  }

  preparedTerminals(store, number) {
    const rows = this.statement(`
      SELECT s.terminal FROM terminal_state AS s
      WHERE s.store=? AND EXISTS (
        SELECT 1 FROM receipts AS r WHERE r.store=s.store AND r.revision=? AND r.terminal=s.terminal
          AND r.kind='prepared' AND r.seq > s.fault_seq
      ) ORDER BY s.terminal
    `).all(store, number);
    return rows.map(({ terminal }) => terminal);
  }

  addReceipt(body, digest, envelope) {
    const { store, terminal, seq, revision, kind } = body;
    this.statement('INSERT INTO receipts VALUES(?,?,?,?,?,?,?)')
      .run(store, terminal, seq, revision, kind, digest, json(envelope));
    this.statement('UPDATE terminal_state SET last_seq=? WHERE store=? AND terminal=?').run(seq, store, terminal);
    if (kind === 'shown') {
      this.statement('UPDATE terminal_state SET shown_revision=?,shown_seq=? WHERE store=? AND terminal=?')
        .run(revision, seq, store, terminal);
    } else if (kind === 'fault') {
      this.statement('UPDATE terminal_state SET fault_seq=? WHERE store=? AND terminal=?').run(seq, store, terminal);
    }
  }

  audit(store, actor, type, detail, now) {
    this.statement('INSERT INTO events(store,actor,type,detail,at) VALUES(?,?,?,?,?)')
      .run(store, actor, type, json(detail), now);
  }

  eventsAfter(store, cursor, limit) {
    return this.statement('SELECT serial,actor,type,detail,at FROM events WHERE store=? AND serial>? ORDER BY serial LIMIT ?')
      .all(store, cursor, limit);
  }
}
