import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, before, after, beforeEach } from 'node:test'

import Config, { storeConfig } from './config.js'
import { clearConfigEnv, OVERRIDE_KEYS } from '../test/env.js'

describe('api.json config', () => {
  let tmp
  let restoreEnv

  before(() => {
    // These assert what api.json holds, so the environment must not override it.
    restoreEnv = clearConfigEnv()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-apijson-'))
    process.env.NICTOOL_CONF_DIR = tmp
  })

  after(() => {
    restoreEnv()
    fs.rmSync(tmp, { recursive: true, force: true })
    Config.cfg = {}
  })

  beforeEach(() => {
    Config.cfg = {}
    for (const key of OVERRIDE_KEYS) {
      if (key !== 'NICTOOL_CONF_DIR') delete process.env[key]
    }
  })

  const writeApiJson = (obj) => fs.writeFileSync(path.join(tmp, 'api.json'), JSON.stringify(obj, null, 2))

  it(`reads sections from NICTOOL_CONF_DIR/api.json`, async () => {
    writeApiJson({ http: { host: '10.0.0.1', port: 8080, group: 'Ops' } })

    const cfg = await Config.get('http')

    assert.equal(cfg.host, '10.0.0.1')
    assert.equal(cfg.port, 8080)
    assert.equal(cfg.group, 'Ops')
  })

  it(`keeps an existing http section, adding only its missing jwt secret`, async () => {
    writeApiJson({ http: { host: 'kept', port: 1234 } })

    const cfg = await Config.get('http')

    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'api.json'), 'utf8'))
    assert.deepEqual([onDisk.http.host, onDisk.http.port], ['kept', 1234])
    assert.match(onDisk.http.jwt.key, /^[0-9a-f]{32}$/)
    assert.equal(cfg.jwt.key, onDisk.http.jwt.key)
  })

  it(`leaves an http section that has its jwt secret alone`, async () => {
    writeApiJson({ http: { host: 'kept', port: 1234, jwt: { key: 'operator-set' } } })
    const before = fs.readFileSync(path.join(tmp, 'api.json'), 'utf8')

    await Config.get('http')

    assert.equal(fs.readFileSync(path.join(tmp, 'api.json'), 'utf8'), before)
  })

  it(`mints http secrets into a drop-in api.json that carries only a store`, async () => {
    writeApiJson({ store: { type: 'json', path: '/var/lib/nictool' } })

    const cfg = await Config.get('http')

    assert.match(cfg.jwt.key, /^[0-9a-f]{32}$/)

    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'api.json'), 'utf8'))
    assert.deepEqual(onDisk.store, { type: 'json', path: '/var/lib/nictool' })
    assert.equal(onDisk.http.jwt.key, cfg.jwt.key)
  })

  it(`derives the mysql section from a mysql store`, async () => {
    writeApiJson({
      store: { type: 'mysql', host: 'db.example.com', port: 3307, user: 'nt', database: 'ntdb' },
    })

    const cfg = await Config.get('mysql')

    assert.equal(cfg.host, 'db.example.com')
    assert.equal(cfg.port, 3307)
    assert.equal(cfg.database, 'ntdb')
    assert.equal(cfg.timezone, '+00:00', 'mysql2 defaults are merged in')
    assert.equal(cfg.type, undefined, 'store-only keys are not leaked to mysql2')
  })

  it(`derives the mysql connection from a DSN-only store`, async () => {
    writeApiJson({ store: { type: 'mysql', dsn: 'mysql://nt:p%40ss@db.example.com:3307/ntdb' } })

    const cfg = await Config.get('mysql')

    assert.deepEqual(
      [cfg.host, cfg.port, cfg.user, cfg.password, cfg.database],
      ['db.example.com', 3307, 'nt', 'p@ss', 'ntdb'],
    )
    assert.equal(cfg.dsn, undefined, 'mysql2 gets the fields, not the DSN')
  })

  it(`lets a store's own fields win over its DSN`, async () => {
    writeApiJson({ store: { type: 'mysql', dsn: 'mysql://nt@dsn-host/ntdb', host: 'field-host' } })

    const cfg = await Config.get('mysql')

    assert.deepEqual([cfg.host, cfg.user, cfg.database], ['field-host', 'nt', 'ntdb'])
  })

  it(`refuses a DSN with parameters, so an ssl option is never dropped`, async () => {
    writeApiJson({ store: { type: 'mysql', dsn: 'mysql://nt:secret@db/ntdb?ssl=true' } })

    await assert.rejects(
      () => Config.get('mysql'),
      (err) => {
        assert.match(err.message, /store\.ssl/)
        assert.doesNotMatch(`${err.message} ${err.input ?? ''}`, /secret/)
        return true
      },
    )
  })

  it(`reports an unparseable DSN without echoing it`, async () => {
    writeApiJson({ store: { type: 'mysql', dsn: 'not a url, secret' } })

    await assert.rejects(
      () => Config.get('mysql'),
      (err) => {
        assert.match(err.message, /not a valid URL/)
        assert.equal(err.input, undefined)
        assert.doesNotMatch(err.message, /secret/)
        return true
      },
    )
  })

  it(`reports a malformed escape in the DSN without echoing it`, async () => {
    writeApiJson({ store: { type: 'mysql', dsn: 'mysql://nt:secret%zz@db/ntdb' } })

    await assert.rejects(
      () => Config.get('mysql'),
      (err) => {
        assert.match(err.message, /percent-encoding/)
        assert.doesNotMatch(err.message, /secret/)
        return true
      },
    )
  })

  it(`takes NICTOOL_DATA_STORE_DSN for the mysql connection`, async () => {
    writeApiJson({ store: { type: 'mysql', host: 'from-file' } })
    process.env.NICTOOL_DATA_STORE_DSN = 'mysql://envuser@env-host:3308/envdb'

    const cfg = await Config.get('mysql')

    assert.deepEqual([cfg.host, cfg.port, cfg.user, cfg.database], ['env-host', 3308, 'envuser', 'envdb'])
  })

  it(`prefers an explicit mysql section over the derived one`, async () => {
    writeApiJson({
      store: { type: 'mysql', host: 'derived' },
      mysql: { host: 'explicit', database: 'nictool' },
    })

    assert.equal((await Config.get('mysql')).host, 'explicit')
  })

  it(`does not derive mysql from a file store`, async () => {
    writeApiJson({ store: { type: 'json', path: '/var/lib/nictool' } })

    await assert.rejects(() => Config.get('mysql'), { code: 'ENOENT' })
  })

  it(`storeConfig reads the store section`, () => {
    writeApiJson({ store: { type: 'json', path: '/var/lib/nictool' } })

    assert.deepEqual(storeConfig(), { type: 'json', path: '/var/lib/nictool' })
  })

  it(`storeConfig lets env override api.json`, () => {
    writeApiJson({ store: { type: 'json', path: '/from/file' } })
    process.env.NICTOOL_DATA_STORE = 'toml'
    process.env.NICTOOL_DATA_STORE_PATH = '/from/env'

    assert.deepEqual(storeConfig(), { type: 'toml', path: '/from/env' })
  })

  it(`lets the environment override the http section`, async () => {
    // docker-compose.yml sets these; a container's api.json is generic and the
    // environment is what points it at the right host.
    writeApiJson({ http: { host: '10.0.0.1', port: 8080 } })
    process.env.NICTOOL_HTTP_HOST = '0.0.0.0'
    process.env.NICTOOL_HTTP_PORT = '3000'

    const cfg = await Config.get('http')

    assert.equal(cfg.host, '0.0.0.0')
    assert.equal(cfg.port, 3000, 'and is coerced to a number')
  })

  it(`lets the environment override the mysql section`, async () => {
    writeApiJson({ mysql: { host: 'db.example.com', database: 'fromfile' } })
    process.env.NICTOOL_DB_HOST = 'db'
    process.env.NICTOOL_DB_NAME = 'fromenv'

    const cfg = await Config.get('mysql')

    assert.equal(cfg.host, 'db')
    assert.equal(cfg.database, 'fromenv')
  })

  it(`storeConfig returns empty when nothing is configured`, () => {
    fs.rmSync(path.join(tmp, 'api.json'), { force: true })

    assert.deepEqual(storeConfig(), {})
  })
})
