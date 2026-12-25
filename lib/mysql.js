import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import mysql from 'mysql2/promise'

import Config from './config.js'

let _debug

// mysql2 no longer enables mysql_clear_password implicitly, so opt in when the
// server asks for it
async function createConnection(cfg) {
  try {
    return await mysql.createConnection(cfg)
  } catch (err) {
    if (err?.code !== 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED') throw err
    return mysql.createConnection({ ...cfg, enableCleartextPlugin: true })
  }
}

function shapeRows(query, rows) {
  return /^(REPLACE|INSERT) INTO/.test(query) ? rows.insertId : rows
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1'])

// where MySQL and MariaDB packages put the server socket: Debian, Ubuntu and
// Arch; RHEL; Homebrew and FreeBSD; MacPorts
export const SOCKET_PATHS = [
  '/run/mysqld/mysqld.sock',
  '/var/run/mysqld/mysqld.sock',
  '/var/lib/mysql/mysql.sock',
  '/tmp/mysql.sock',
  '/opt/local/var/run/mysql8/mysqld.sock',
  '/opt/local/var/run/mariadb/mysqld.sock',
]

/**
 * A socket the server made: anyone can create one in a world-writable
 * directory such as /tmp, and a socket counts as a secure channel, so the
 * password would go to whoever listens. lstat, so a planted symlink isn't one.
 */
export function trustedSocket(file) {
  const socket = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!socket?.isSocket()) return false
  if ([0, process.getuid?.()].includes(socket.uid)) return true
  const dir = fs.statSync(path.dirname(file), { throwIfNoEntry: false })
  return Boolean(dir) && (dir.mode & 0o002) === 0
}

/**
 * Over a socket, auth_socket and unix_socket let in the OS user of the same
 * name whatever the password, and the server may skip the client's plugin
 * entirely, so it can't be refused once connected.
 */
export function peerAuthPossible(cfg) {
  return process.getuid?.() === 0 || os.userInfo().username === cfg.user
}

/**
 * Whether the server reached through conn checks this account's password. An
 * account mapped to an OS user by auth_socket or unix_socket gets in by peer
 * credentials alone; one that can't be read is taken as one.
 */
export async function passwordChecked(conn) {
  try {
    const [[row]] = await conn.query('SHOW CREATE USER CURRENT_USER()')
    return !/auth_socket|unix_socket/i.test(Object.values(row ?? {}).join(' ')) && Boolean(row)
  } catch {
    return false
  }
}

/**
 * The server socket to try for a loopback host with no socket or TLS set.
 * Over TCP without TLS, a caching_sha2_password login after a server restart
 * needs the server's RSA key, which mysql2 won't fetch over plain TCP.
 */
export function localSocket(cfg, exists = trustedSocket) {
  if (process.platform === 'win32' || cfg.socketPath || cfg.ssl || !LOOPBACK.has(cfg.host)) return
  if (peerAuthPossible(cfg)) return
  return SOCKET_PATHS.find(exists)
}

class Mysql {
  constructor() {
    if (Mysql._instance) return Mysql._instance
    Mysql._instance = this
    this.debug(Config.debug)
  }

  async connect() {
    this.dbh = await this.open()
    if (_debug) console.log(`MySQL connection id ${this.dbh.connection.connectionId}`)
    return this.dbh
  }

  /** A new connection, with options beyond api.json's. */
  async open(options = {}) {
    const connCfg = { ...(await Config.get('mysql')), ...options }
    if (connCfg.socketPath === '') delete connCfg.socketPath

    if (this.socket === undefined) this.socket = (await this.#socketServing(connCfg)) ?? null
    if (this.socket && !trustedSocket(this.socket)) this.socket = null
    if (this.socket) {
      const conn = await mysql
        .createConnection({ ...connCfg, socketPath: this.socket })
        .catch(() => undefined)
      if (conn) return conn
      this.socket = null
    }
    return createConnection(connCfg)
  }

  // The socket, if it reaches the server on the configured port. A socket
  // login can fail where TCP works: MySQL keeps user@localhost and
  // user@127.0.0.1 as separate accounts.
  async #socketServing(connCfg) {
    const socketPath = localSocket(connCfg)
    if (!socketPath) return
    // never with the cleartext plugin, which would send the password as is
    const conn = await mysql.createConnection({ ...connCfg, socketPath }).catch(() => undefined)
    if (!conn) return
    try {
      const [[{ port }]] = await conn.query('SELECT @@port AS port')
      if (port !== Number(connCfg.port ?? 3306)) return undefined
      return (await passwordChecked(conn)) ? socketPath : undefined
    } catch {
      return undefined
    } finally {
      await conn.end().catch(() => conn.destroy())
    }
  }

  // A transaction gets its own connection so concurrent requests stay isolated.
  async transaction(fn) {
    const conn = await this.open()
    try {
      await conn.beginTransaction()
      const tx = {
        execute: async (query, paramsArray) => {
          const [rows] = await conn.execute(query, paramsArray ?? [])
          return shapeRows(query, rows)
        },
      }
      const result = await fn(tx)
      await conn.commit()
      return result
    } catch (err) {
      await conn.rollback().catch(() => {})
      throw err
    } finally {
      // GET_LOCK lives as long as the session, so a failed end must not leave it open
      await conn.end().catch(() => conn.destroy())
    }
  }

  async execute(query, paramsArray) {
    if (!this.dbh || this.dbh?.connection?._closing) {
      if (_debug) console.log(`(re)connecting to MySQL`)
      this.dbh = await this.connect()
    }

    if (_debug) console.log(query)
    if (_debug) console.log(paramsArray)
    const [rows, fields] = await this.dbh.execute(query, paramsArray)
    if (_debug) {
      if (fields) console.log(fields)
      console.log(rows)
    }

    return shapeRows(query, rows)
  }

  // Column names can come from payload keys, so they are quoted as
  // identifiers; values are always bound.
  insert(table, params = {}) {
    const columns = Object.keys(params).map(escapeId)
    return [
      `INSERT INTO ${table} (${columns.join(',')}) VALUES(${columns.map(() => '?')})`,
      Object.values(params),
    ]
  }

  select(query, params = {}) {
    return this.whereConditions(query, params)
  }

  // where is an object of column values, or SQL whose placeholders the
  // caller binds after the SET values
  update(table, where, params = {}) {
    const set = Object.keys(params).map((col) => `${escapeId(col)}=?`)
    const [conditions, whereValues] = typeof where === 'string' ? [where, []] : equalities(where)
    return [
      `UPDATE ${table} SET ${set.join(',')} WHERE ${conditions}`,
      [...Object.values(params), ...whereValues],
    ]
  }

  delete(table, params) {
    return this.whereConditions(`DELETE FROM ${table}`, params)
  }

  whereConditions(query, params) {
    if (Array.isArray(params)) return [query, [...params]]
    if (typeof params !== 'object' || Object.keys(params).length === 0) return [query, []]
    const [conditions, values] = equalities(params)
    return [`${query} WHERE ${conditions}`, values]
  }

  async disconnect(dbh) {
    const d = dbh || this.dbh
    if (!d) return
    // Forget the singleton handle first so a concurrent/second disconnect is a
    // no-op and the next execute() reconnects instead of reusing a dead handle.
    if (!dbh) this.dbh = null
    if (d.connection?._closing) return
    if (_debug) console.log(`MySQL connection id ${d.connection?.connectionId}`)
    await d.end()
  }

  debug(val) {
    if (val !== undefined) _debug = val
    return _debug
  }
}

const { escapeId } = mysql

function equalities(params) {
  const columns = Object.keys(params).map((col) => `${escapeId(col)}=?`)
  return [columns.join(' AND '), Object.values(params)]
}

export default new Mysql()
