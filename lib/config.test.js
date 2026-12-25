import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, before, after } from 'node:test'

import Config, { loadPEM, loadPEMSync } from './config.js'

const envOverrideKeys = [
  'NICTOOL_DB_HOST',
  'NICTOOL_DB_PORT',
  'NICTOOL_DB_USER',
  'NICTOOL_DB_USER_PASSWORD',
  'NICTOOL_DB_NAME',
  'NICTOOL_HTTP_HOST',
  'NICTOOL_HTTP_PORT',
]

describe('config', () => {
  const savedEnv = {}

  before(() => {
    for (const key of envOverrideKeys) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    Config.cfg = {}
  })

  after(() => {
    for (const key of envOverrideKeys) {
      if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key]
      else delete process.env[key]
    }
    Config.cfg = {}
  })

  describe('get', () => {
    it(`loads mysql config`, async () => {
      const cfg = await Config.get('mysql')
      delete cfg.password
      delete cfg.user
      assert.deepEqual(structuredClone(cfg), mysqlCfg)
    })

    it(`loads mysql config synchronously`, () => {
      const cfg = Config.getSync('mysql')
      delete cfg.password
      delete cfg.user
    })

    it(`loads mysql config (from cache)`, async () => {
      process.env.NODE_DEBUG = 1
      const cfg = await Config.get('mysql')
      delete cfg.password
      delete cfg.user
      assert.deepEqual(structuredClone(cfg), mysqlCfg)
      process.env.NODE_DEBUG = ''
    })

    it(`loads http config`, async () => {
      const cfg = await Config.get('http')
      const { tls, ...rest } = cfg
      delete rest.password
      delete rest.jwt.key
      assert.deepEqual(structuredClone(rest), httpCfg)
    })

    it(`loads http config synchronously`, () => {
      const cfg = Config.getSync('http')
      const { tls, ...rest } = cfg
      delete rest.password
      delete rest.jwt.key
      assert.deepEqual(structuredClone(rest), httpCfg)
    })

    it(`loads tls from conf.d/*.pem when present`, async () => {
      const cfg = await Config.get('http')
      if (!cfg.tls) return // no PEM on this host — skip
      assert.match(cfg.tls.key, /-----BEGIN.*PRIVATE KEY-----/)
      assert.match(cfg.tls.cert, /-----BEGIN CERTIFICATE-----/)
    })

    it(`detects NODE_DEBUG env`, async () => {
      process.env.NODE_DEBUG = 1
      await Config.get('mysql')
      assert.equal(Config.debug, true)

      process.env.NODE_DEBUG = ''
      await Config.get('mysql')
      assert.equal(Config.debug, false)
    })
  })
})

const mysqlCfg = {
  host: '127.0.0.1',
  port: 3306,
  socketPath: '',
  database: 'nictool',
  timezone: '+00:00',
  dateStrings: ['DATETIME', 'TIMESTAMP'],
  decimalNumbers: true,
}

const httpCfg = {
  host: 'localhost',
  port: 3000,
  keepAlive: false,
  group: 'NicTool',
  jwt: {},
}

describe('TLS from a .pem', () => {
  const KEY = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----'
  const CERT = '-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----'
  let dir

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-pem-'))
  })

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('passes over a certificate without its key, such as a CA', async () => {
    fs.writeFileSync(path.join(dir, 'a-ca.pem'), CERT)
    assert.equal(await loadPEM(dir), null)
    assert.equal(loadPEMSync(dir), null)

    fs.writeFileSync(path.join(dir, 'b-server.pem'), `${KEY}\n${CERT}`)
    for (const tls of [await loadPEM(dir), loadPEMSync(dir)]) {
      assert.deepEqual(tls, { key: `${KEY}\n`, cert: `${CERT}\n` })
    }
  })

  it("leaves api.json's certificate in place", async () => {
    const savedDir = process.env.NICTOOL_CONF_DIR
    const savedCfg = Config.cfg
    const tls = { key: 'from api.json', cert: 'from api.json' }
    fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({ http: { port: 3000, tls } }))
    process.env.NICTOOL_CONF_DIR = dir
    try {
      Config.cfg = {}
      assert.deepEqual((await Config.get('http')).tls, tls)
      Config.cfg = {}
      assert.deepEqual(Config.getSync('http').tls, tls)
    } finally {
      process.env.NICTOOL_CONF_DIR = savedDir
      Config.cfg = savedCfg
    }
  })
})
