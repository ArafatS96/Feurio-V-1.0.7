import {sql} from './resources.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomInt } from 'node:crypto';
import { check } from './common.js';

const defaults = {
  channel: null, message: null, target: null, retired: [],
  welcome: { enabled: true, style: 'clean', template: '' },
  presence: {
    interval: 60, mode: 'auto', index: 0, next: 0,
    items: [{ type: 3, name: '{member_count} members' }, { type: 0, name: 'Community games' }]
  }
};

export class Store {
  constructor(path, guild) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.guild = guild;
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA cache_size=-1536;
      PRAGMA wal_autocheckpoint=256;
      PRAGMA journal_size_limit=4194304;
      CREATE TABLE IF NOT EXISTS config(guild TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS giveaways(
        id TEXT PRIMARY KEY, guild TEXT NOT NULL, channel TEXT NOT NULL,
        prize TEXT NOT NULL, count INTEGER NOT NULL, deadline INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', winners TEXT NOT NULL DEFAULT '[]',
        drawn TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1,
        synced INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS due ON giveaways(guild,status,deadline);
      CREATE INDEX IF NOT EXISTS dirty ON giveaways(guild) WHERE revision<>synced;
      CREATE TABLE IF NOT EXISTS entries(
        giveaway TEXT REFERENCES giveaways(id) ON DELETE CASCADE, user TEXT NOT NULL,
        PRIMARY KEY(giveaway,user)
      ) WITHOUT ROWID;
    `);
    sql(this.db,'INSERT OR IGNORE INTO config VALUES (?,?)').run(guild, JSON.stringify(defaults));
  }

  config() {
    const config = JSON.parse(sql(this.db,'SELECT body FROM config WHERE guild=?').get(this.guild).body);
    // Older config rows acquire the new settings on their next normal write.
    config.welcome = { ...defaults.welcome, ...config.welcome };
    config.retired ??= [];
    config.presence = { ...structuredClone(defaults.presence), ...config.presence };
    return config;
  }

  // Synchronous read/modify/write. No async boundaries inside a transaction.
  change(fn) {
    const config = this.config();
    fn(config);
    sql(this.db,'UPDATE config SET body=? WHERE guild=?').run(JSON.stringify(config), this.guild);
    return config;
  }

  hasGiveaway(id) {
    return Boolean(sql(this.db,'SELECT 1 FROM giveaways WHERE id=?').get(id));
  }

  create(id, channel, prize, count, deadline) {
    sql(this.db,'INSERT INTO giveaways(id,guild,channel,prize,count,deadline) VALUES(?,?,?,?,?,?)')
      .run(id, this.guild, channel, prize, count, deadline);
  }

  get(id) {
    const g = sql(this.db,`SELECT *, (SELECT count(*) FROM entries WHERE giveaway=id) AS total
      FROM giveaways WHERE guild=? AND id=?`).get(this.guild, id);
    check(g, 'Giveaway not found. Use the giveaway message ID from this server.');
    return { ...g, winners: JSON.parse(g.winners), drawn: JSON.parse(g.drawn) };
  }

  activeCount() {
    return sql(this.db,"SELECT COUNT(*) AS n FROM giveaways WHERE guild=? AND status='active'").get(this.guild).n;
  }

  active() {
    return sql(this.db,"SELECT id,prize,channel,deadline FROM giveaways WHERE guild=? AND status='active' ORDER BY deadline")
      .all(this.guild);
  }

  pending() {
    return sql(this.db,'SELECT id FROM giveaways WHERE guild=? AND revision<>synced').all(this.guild);
  }

  mark(id, revision) {
    sql(this.db,'UPDATE giveaways SET synced=? WHERE guild=? AND id=? AND revision=?')
      .run(revision, this.guild, id, revision);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  enter(id, channel, user, now) {
    return this.transaction(() => {
      const g = sql(this.db,'SELECT channel,status,deadline FROM giveaways WHERE guild=? AND id=?')
        .get(this.guild, id);
      check(g?.channel === channel && g.status === 'active' && now < g.deadline, 'This giveaway is closed.');
      const added = sql(this.db,'INSERT OR IGNORE INTO entries VALUES(?,?)').run(id, user).changes;
      if (added) sql(this.db,'UPDATE giveaways SET revision=revision+1 WHERE id=?').run(id);
      return Boolean(added);
    });
  }

  finish(id, action) {
    return this.transaction(() => {
      const g = this.get(id);
      const reroll = action === 'reroll';
      check(['end','cancel','reroll'].includes(action), 'Invalid action.');
      check(reroll ? g.status === 'ended' : g.status === 'active',
        reroll ? 'Only completed giveaways can be rerolled.' : 'Giveaway already closed.');
      const winners = [];
      if (action !== 'cancel') {
        const used = new Set(g.drawn);
        // Reservoir sampling keeps one row plus the requested winner slots
        // in memory. Past draws remain excluded even after a restart.
        let eligible=0;
        for (const {user} of sql(this.db,'SELECT user FROM entries WHERE giveaway=?').iterate(id)) {
          if (used.has(user)) continue;
          eligible++;
          if (winners.length < g.count) winners.push(user);
          else {
            const slot=randomInt(eligible);
            if (slot < g.count) winners[slot]=user;
          }
        }
        check(!reroll || eligible, 'No new eligible entrants remain. The previous result is unchanged.');
        for (let i=winners.length-1; i>0; i--) {
          const j=randomInt(i+1);
          [winners[i],winners[j]]=[winners[j],winners[i]];
        }
      }
      sql(this.db,`UPDATE giveaways SET status=?,winners=?,drawn=?,revision=revision+1 WHERE id=?`)
        .run(action === 'cancel' ? 'cancelled' : 'ended', JSON.stringify(winners),
          JSON.stringify([...g.drawn, ...winners]), id);
      return winners;
    });
  }

  close() { this.db.close(); }
}
