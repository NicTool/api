import assert from 'node:assert/strict'
import fs from 'node:fs'
import { beforeEach, describe, it } from 'node:test'
import mysql from 'mysql2/promise'

import Config from './config.js'
import Mysql, { SOCKET_PATHS, localSocket } from './mysql.js'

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
    t.mock.method(fs, 'statSync', (file) => ({ isSocket: () => file === SOCKET_PATHS[0] }))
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

  it('uses TCP when the socket login fails', async (t) => {
    serve(t, { socketLogin: false })
    await Mysql.open()
    assert.deepEqual(opened, [SOCKET_PATHS[0], 'tcp'])
  })
})
