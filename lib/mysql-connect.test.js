import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import mysql from 'mysql2/promise'

import Config from './config.js'
import Mysql from './mysql.js'

const needsCleartext = () =>
  Object.assign(new Error('needs cleartext'), { code: 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED' })

describe('Mysql.open', () => {
  const serve = (t, login) => {
    const opened = []
    t.mock.method(Config, 'get', async () => ({ host: '127.0.0.1', serverPublicKey: 'PEM' }))
    t.mock.method(mysql, 'createConnection', async (cfg) => {
      opened.push(cfg)
      return login(cfg)
    })
    return opened
  }

  it("passes api.json's server key to mysql2", async (t) => {
    const opened = serve(t, () => ({}))
    await Mysql.open()
    assert.equal(opened[0].serverPublicKey, 'PEM')
  })

  it('opts in to cleartext when the server asks', async (t) => {
    const opened = serve(t, (cfg) => {
      if (!cfg.enableCleartextPlugin) throw needsCleartext()
      return {}
    })
    await Mysql.open()
    assert.deepEqual(
      opened.map((cfg) => Boolean(cfg.enableCleartextPlugin)),
      [false, true],
    )
  })

  it('passes on any other refusal', async (t) => {
    serve(t, () => {
      throw Object.assign(new Error('Access denied'), { code: 'ER_ACCESS_DENIED_ERROR' })
    })
    await assert.rejects(Mysql.open(), { code: 'ER_ACCESS_DENIED_ERROR' })
  })
})
