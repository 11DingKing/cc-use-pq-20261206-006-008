import { createPublicKey } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hash, reject } from '../security/input.js';
import { issueReceipt, readInstruction } from '../distribution/protocol.js';

export class Terminal {
  #db;
  #store;
  #terminal;
  #authority;
  #privateKey;

  constructor({ database, store, terminal, authority, privateKey }) {
    if (authority.asymmetricKeyType !== 'ed25519' || privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('terminal requires Ed25519 keys');
    }
    this.#store = store;
    this.#terminal = terminal;
    this.#authority = authority;
    this.#privateKey = privateKey;
    this.#db = new DatabaseSync(database);
    const identity = hash(JSON.stringify([store, terminal,
      authority.export({ type: 'spki', format: 'der' }).toString('base64url'),
      createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url')]));
    try {
      this.#db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      this.#write(() => this.#initialize(identity));
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #initialize(identity) {
    const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
    if (version === 1) {
      if (this.#state()?.identity !== identity) throw new Error('device journal belongs to another trust scope');
      return;
    }
    const table = this.#db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
    if (version || table) throw new Error('unsupported device journal schema');
    this.#db.exec(`
      CREATE TABLE local_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        identity TEXT NOT NULL, seq INTEGER NOT NULL, current INTEGER, healthy INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE staged (
        revision INTEGER PRIMARY KEY, digest TEXT NOT NULL, release_hash TEXT NOT NULL,
        body TEXT NOT NULL CHECK(json_valid(body)), last_prepared INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE pending (
        seq INTEGER PRIMARY KEY, packet TEXT NOT NULL CHECK(json_valid(packet))
      ) STRICT;
      PRAGMA user_version=1;
    `);
    this.#db.prepare('INSERT INTO local_state VALUES(1,?,0,NULL,0)').run(identity);
  }

  #write(work) {
    return this.#transaction('BEGIN IMMEDIATE', work);
  }

  #transaction(begin, work) {
    this.#db.exec(begin);
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #state() {
    return this.#db.prepare('SELECT identity,seq,current,healthy FROM local_state WHERE singleton=1').get();
  }

  #staged(number) {
    return this.#db.prepare('SELECT * FROM staged WHERE revision=?').get(number);
  }

  #emit(state, kind, number, prepareHash) {
    const sequence = state.seq + 1;
    const packet = issueReceipt(this.#privateKey, {
      v: 1, kind, store: this.#store, terminal: this.#terminal, revision: number, seq: sequence, prepareHash,
    });
    this.#db.prepare('UPDATE local_state SET seq=? WHERE singleton=1').run(sequence);
    this.#db.prepare('INSERT INTO pending(seq,packet) VALUES(?,?)').run(sequence, JSON.stringify(packet));
    return packet;
  }

  close() {
    this.#db.close();
  }

  apply(envelope) {
    const { body, hash } = readInstruction(this.#authority, envelope);
    if (body.store !== this.#store || body.terminal !== this.#terminal) {
      reject(403, 'instruction_scope', 'the instruction addresses a different terminal');
    }
    return this.#write(() => {
      const state = this.#state();
      if (state.current !== null && body.revision < state.current) {
        reject(409, 'instruction_regression', 'an older generation cannot replace the display');
      }
      const recorded = this.#staged(body.revision);
      if (body.kind === 'prepare') {
        if (recorded?.digest === hash && recorded.last_prepared) return null;
        if (recorded && recorded.digest !== hash) {
          reject(409, 'preparation_collision', 'a different package already occupies this generation');
        }
        const packet = this.#emit(state, 'prepared', body.revision, hash);
        this.#db.prepare(`
          INSERT INTO staged VALUES(?,?,?,?,?)
          ON CONFLICT(revision) DO UPDATE SET last_prepared=excluded.last_prepared
        `).run(body.revision, hash, body.releaseHash, JSON.stringify(body), packet.body.seq);
        return packet;
      }
      if (!recorded?.last_prepared || recorded.digest !== body.prepareHash || recorded.release_hash !== body.releaseHash) {
        reject(409, 'package_not_staged', 'switch requires the exact successfully staged package');
      }
      if (state.current === body.revision && state.healthy) return null;
      this.#db.prepare('UPDATE local_state SET current=?, healthy=1 WHERE singleton=1').run(body.revision);
      this.#db.prepare('DELETE FROM staged WHERE revision<?').run(body.revision);
      return this.#emit(state, 'shown', body.revision, recorded.digest);
    });
  }

  fault() {
    return this.#write(() => {
      const state = this.#state();
      const known = state.current === null
        ? this.#db.prepare('SELECT * FROM staged ORDER BY revision DESC LIMIT 1').get()
        : this.#staged(state.current);
      if (!known) reject(409, 'no_known_package', 'no instruction can be attached to the fault');
      this.#db.exec('UPDATE local_state SET healthy=0 WHERE singleton=1; UPDATE staged SET last_prepared=0');
      return this.#emit(state, 'fault', known.revision, known.digest);
    });
  }

  #display() {
    const row = this.#db.prepare(`
      SELECT g.revision,g.body FROM local_state AS s
      JOIN staged AS g ON g.revision=s.current WHERE s.singleton=1 AND s.healthy=1
    `).get();
    if (!row) return null;
    const body = JSON.parse(row.body);
    return { revision: row.revision, currency: body.currency, entries: body.entries };
  }

  display() {
    return this.#display();
  }

  localStatus() {
    return this.#transaction('BEGIN', () => {
      const state = this.#state();
      const staged = this.#db.prepare('SELECT revision,digest,last_prepared FROM staged ORDER BY revision').all();
      const pending = this.#db.prepare('SELECT COUNT(*) AS count,MIN(seq) AS oldest FROM pending').get();
      return {
        store: this.#store,
        terminal: this.#terminal,
        display: this.#display(),
        current: state.current,
        lastSequence: state.seq,
        pendingReceipts: { count: pending.count, oldest: pending.oldest },
        preparations: staged.map((row) => ({
          revision: row.revision,
          prepareHash: row.digest,
          valid: Boolean(row.last_prepared),
        })),
      };
    });
  }

  pendingReceipts() {
    return this.#db.prepare('SELECT packet FROM pending ORDER BY seq LIMIT 256').all()
      .map(({ packet }) => JSON.parse(packet));
  }

  markDelivered(sequence) {
    this.#db.prepare('DELETE FROM pending WHERE seq=?').run(sequence);
  }
}
