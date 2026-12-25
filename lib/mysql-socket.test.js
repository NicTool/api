import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import mysql from 'mysql2/promise'

import Config from './config.js'
import Mysql, { SOCKET_PATHS, localSocket, trustedSocket } from './mysql.js'

const local = { host: '127.0.0.1', port: 3306, user: 'nt' }

// The rules skip the socket for root, which runs the tests in a container.
beforeEach(() => {
  mock.method(process, 'getuid', () => 4242)
})
afterEach(() => {
  mock.restoreAll()
})
const passwordAccount = "CREATE USER 'nt'@'localhost' IDENTIFIED WITH 'caching_sha2_password' AS '$A$005$x'"

describe('localSocket', { skip: process.platform === 'win32' && 'no unix sockets' }, () => {
  it('finds a server socket for a loopback host', () => {
    for (const host of ['localhost', '127.0.0.1', '::1']) {
      assert.equal(
        localSocket({ ...local, host }, (file) => file === SOCKET_PATHS[3]),
        SOCKET_PATHS[3],
      )
    }
  })

  it('leaves remote hosts, a chosen socket and TLS alone', () => {
    const exists = () => true
    assert.equal(localSocket({ ...local, host: 'db.example.com' }, exists), undefined)
    assert.equal(localSocket({ ...local, socketPath: '/srv/my.sock' }, exists), undefined)
    assert.equal(localSocket({ ...local, ssl: {} }, exists), undefined)
    assert.equal(
      localSocket(local, () => false),
      undefined,
    )
  })
})

describe('peer authentication', { skip: process.platform === 'win32' && 'no unix sockets' }, () => {
  const exists = () => true

  it('skips the socket for the MySQL user named like this OS user', () => {
    assert.equal(localSocket({ ...local, user: os.userInfo().username }, exists), undefined)
    assert.equal(localSocket(local, exists), SOCKET_PATHS[0])
  })

  it('skips the socket when running as root', (t) => {
    t.mock.method(process, 'getuid', () => 0)
    assert.equal(localSocket(local, exists), undefined)
  })
})

describe('trustedSocket', { skip: process.platform === 'win32' && 'no unix sockets' }, () => {
  const stat = (t, { isSocket = true, uid, dirMode }) => {
    t.mock.method(fs, 'lstatSync', () => ({ isSocket: () => isSocket, uid }))
    t.mock.method(fs, 'statSync', () => ({ mode: dirMode }))
  }
  const stranger = process.getuid() + 1

  it("refuses a stranger's socket in a world-writable directory", (t) => {
    stat(t, { uid: stranger, dirMode: 0o41777 })
    assert.equal(trustedSocket('/tmp/mysql.sock'), false)
  })

  it('trusts a socket of root or of this user, or in a closed directory', (t) => {
    stat(t, { uid: process.getuid(), dirMode: 0o41777 })
    assert.equal(trustedSocket('/tmp/mysql.sock'), true)
    t.mock.restoreAll()
    stat(t, { uid: 0, dirMode: 0o41777 })
    assert.equal(trustedSocket('/tmp/mysql.sock'), true)
    t.mock.restoreAll()
    stat(t, { uid: stranger, dirMode: 0o40755 })
    assert.equal(trustedSocket('/run/mysqld/mysqld.sock'), true)
  })

  it('refuses what is not a socket, such as a symlink to one', (t) => {
    stat(t, { isSocket: false, uid: process.getuid(), dirMode: 0o40755 })
    assert.equal(trustedSocket('/tmp/mysql.sock'), false)
  })
})

describe('Mysql.open', { skip: process.platform === 'win32' && 'no unix sockets' }, () => {
  const fakeConnection = (port, account) => ({
    query: async (sql) => {
      if (port instanceof Error) throw port
      if (!/SHOW CREATE USER/.test(sql)) return [[{ port }]]
      if (account instanceof Error) throw account
      return [[{ 'CREATE USER for nt@localhost': account }]]
    },
    end: async () => {
      if (port instanceof Error) throw port
    },
    destroy() {},
  })

  let opened
  const serve = (
    t,
    { socketPort = 3306, socketLogin = () => true, tcpLogin = () => true, account = passwordAccount } = {},
  ) => {
    opened = []
    t.mock.method(Config, 'get', async () => ({ ...local, socketPath: '' }))
    t.mock.method(fs, 'lstatSync', (file) => ({ isSocket: () => file === SOCKET_PATHS[0], uid: 0 }))
    t.mock.method(mysql, 'createConnection', async (cfg) => {
      opened.push(cfg.socketPath ?? (cfg.enableCleartextPlugin ? 'tcp cleartext' : 'tcp'))
      if (cfg.socketPath && !socketLogin()) throw new Error('Access denied')
      if (!cfg.socketPath && !tcpLogin(cfg)) {
        throw Object.assign(new Error('needs cleartext'), { code: 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED' })
      }
      return fakeConnection(cfg.socketPath ? socketPort : 3306, account)
    })
  }

  beforeEach(() => {
    Mysql.socket = undefined
  })

  it('uses TCP for an account the socket lets in by peer credentials', async (t) => {
    for (const account of [
      "CREATE USER 'nt'@'localhost' IDENTIFIED WITH 'auth_socket'",
      "CREATE USER `nt`@`localhost` IDENTIFIED VIA mysql_native_password USING 'invalid' OR unix_socket",
    ]) {
      Mysql.socket = undefined
      serve(t, { account })
      await Mysql.open()
      assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp'], account)
      t.mock.restoreAll()
    }
  })

  it("uses TCP when the account's authentication can't be read", async (t) => {
    serve(t, { account: new Error('denied') })
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp'])
  })

  it('uses the socket when it serves the configured port, and remembers that', async (t) => {
    serve(t)
    await Mysql.open()
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], SOCKET_PATHS[0], SOCKET_PATHS[0]])
  })

  it('uses TCP when the socket is another server, and remembers that', async (t) => {
    serve(t, { socketPort: 3307 })
    await Mysql.open()
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp', 'tcp'])
  })

  it('drops the socket once it is no longer one the server made', async (t) => {
    serve(t)
    await Mysql.open()
    t.mock.method(fs, 'lstatSync', () => ({ isSocket: () => true, uid: process.getuid() + 1 }))
    t.mock.method(fs, 'statSync', () => ({ mode: 0o41777 }))
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], SOCKET_PATHS[0], 'tcp'])
  })

  it('uses TCP when the socket login fails', async (t) => {
    serve(t, { socketLogin: () => false })
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp'])
  })

  it('uses TCP when a socket that worked stops letting it in', async (t) => {
    let logins = 0
    serve(t, { socketLogin: () => ++logins < 3 })
    await Mysql.open()
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], SOCKET_PATHS[0], SOCKET_PATHS[0], 'tcp'])
  })

  it("uses TCP when the socket's server won't say its port", async (t) => {
    serve(t, { socketPort: new Error('lost connection') })
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp'])
  })

  it('opts in to cleartext only over TCP, when the server asks', async (t) => {
    serve(t, { socketLogin: () => false, tcpLogin: (cfg) => cfg.enableCleartextPlugin })
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp', 'tcp cleartext'])
  })

  it('passes on any other refusal', async (t) => {
    serve(t, { socketLogin: () => false })
    t.mock.method(mysql, 'createConnection', async () => {
      throw Object.assign(new Error('Access denied'), { code: 'ER_ACCESS_DENIED_ERROR' })
    })
    await assert.rejects(Mysql.open(), { code: 'ER_ACCESS_DENIED_ERROR' })
  })
})
