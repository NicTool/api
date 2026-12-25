import assert from 'node:assert/strict'
import fs from 'node:fs'
import { beforeEach, describe, it } from 'node:test'
import mysql from 'mysql2/promise'

import Config from './config.js'
import Mysql, { SOCKET_PATHS, localSocket, trustedSocket } from './mysql.js'

const local = { host: '127.0.0.1', port: 3306 }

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
  const fakeConnection = (port) => ({
    query: async () => [[{ port }]],
    end: async () => {},
    destroy() {},
  })

  let opened
  const serve = (t, { socketPort = 3306, socketLogin = true } = {}) => {
    opened = []
    t.mock.method(Config, 'get', async () => ({ ...local, socketPath: '' }))
    t.mock.method(fs, 'lstatSync', (file) => ({ isSocket: () => file === SOCKET_PATHS[0], uid: 0 }))
    t.mock.method(mysql, 'createConnection', async (cfg) => {
      opened.push(cfg.socketPath ?? 'tcp')
      if (cfg.socketPath && !socketLogin) throw new Error('Access denied')
      return fakeConnection(cfg.socketPath ? socketPort : 3306)
    })
  }

  beforeEach(() => {
    Mysql.socket = undefined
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
    serve(t, { socketLogin: false })
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp'])
  })
})
