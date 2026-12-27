import { randomUUID } from 'node:crypto';
import { ReaderRefusal, type Conn } from '../reader/types.js';

const NAME = /^spike_[0-9a-f]{32}$/;

/** The databases created by this run. Spike writes are allowed only into these. */
export class SpikeRegistry {
  private readonly owned = new Set<string>();

  async create(c: Conn): Promise<string> {
    const db = `spike_${randomUUID().replaceAll('-', '')}`;
    await c.query(`CREATE DATABASE ${c.escapeId(db)}`);
    this.owned.add(db);
    return db;
  }

  assertOwned(db: string): void {
    if (!NAME.test(db) || !this.owned.has(db)) {
      throw new ReaderRefusal('restore-guard', `Refusing to write to ${db}: not created by this spike run`);
    }
  }

  async dropAll(c: Conn): Promise<void> {
    for (const db of this.owned) {
      if (NAME.test(db)) await c.query(`DROP DATABASE IF EXISTS ${c.escapeId(db)}`);
    }
    this.owned.clear();
  }
}
