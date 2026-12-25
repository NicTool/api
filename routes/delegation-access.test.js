import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { init } from './index.js'
import { storeType } from '../lib/config.js'
import Group from '../lib/group/index.js'
import Mysql from '../lib/mysql.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import ZoneRecord from '../lib/zone_record/index.js'

import groupCase from './test/group.json' with { type: 'json' }
import userCase from './test/user.json' with { type: 'json' }
import zoneCase from './test/zone.json' with { type: 'json' }

const owner = 5130
const delegate = 5131
const limited = 5139
// whole: delegated with edits and new records allowed, deletions not
// partly: one record delegated, editable
// private: nothing delegated
const zones = { whole: 5132, partly: 5133, private: 5134 }
const records = { whole: 5135, partly: 5136, partlyOther: 5137, private: 5138 }

let server
let headers
let limitedHeaders

const zoneName = (key) => `${key}.route-deleg.example.com`

async function cleanup() {
  if (storeType() !== 'mysql') return
  await Mysql.execute('DELETE FROM nt_delegate WHERE nt_group_id = ?', [delegate])
  for (const zid of Object.values(zones)) {
    await ZoneRecord.destroy({ zid })
    await Zone.destroy({ id: zid })
  }
  for (const uid of [delegate, limited]) await User.destroy({ id: uid })
  for (const gid of [owner, delegate]) await Group.destroy({ id: gid })
}

async function delegateObject(type, id, perms) {
  await Mysql.execute(
    `INSERT INTO nt_delegate (nt_group_id, nt_object_id, nt_object_type, delegated_by_id,
      perm_write, perm_delete, perm_delegate, zone_perm_add_records, zone_perm_delete_records)
      VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    [
      delegate,
      id,
      type,
      ...['write', 'delete', 'delegate', 'add_records', 'delete_records'].map((p) => (perms[p] ? 1 : 0)),
    ],
  )
}

const inject = (method, url, payload) => server.inject({ method, url, headers, payload })

describe(
  'delegated zones and records',
  { skip: storeType() !== 'mysql' && 'delegation is kept only on MySQL' },
  () => {
    before(async () => {
      await cleanup()
      for (const gid of [owner, delegate]) {
        await Group.create({ ...groupCase, id: gid, parent_gid: 0, name: `g${gid}.route-deleg.example.com` })
      }
      await User.create({
        ...userCase,
        id: delegate,
        gid: delegate,
        email: 'route-deleg@example.com',
        username: `route-deleg-${delegate}`,
      })
      for (const [key, id] of Object.entries(zones)) {
        await Zone.create({ ...zoneCase, id, gid: owner, zone: zoneName(key) })
      }
      const record = (id, zid, owner) => ({ id, zid, owner, ttl: 300, type: 'A', address: '192.0.2.1' })
      await ZoneRecord.create(record(records.whole, zones.whole, `www.${zoneName('whole')}.`))
      await ZoneRecord.create(record(records.partly, zones.partly, `www.${zoneName('partly')}.`))
      await ZoneRecord.create(record(records.partlyOther, zones.partly, `mail.${zoneName('partly')}.`))
      await ZoneRecord.create(record(records.private, zones.private, `www.${zoneName('private')}.`))

      await delegateObject('ZONE', zones.whole, { write: true, add_records: true })
      await delegateObject('ZONERECORD', records.partly, { write: true, delete: true })

      // a user of the same group whose own permissions stop at editing zones
      await User.create({
        ...userCase,
        id: limited,
        gid: delegate,
        email: 'route-deleg-limited@example.com',
        username: `route-deleg-${limited}`,
        inherit_group_permissions: false,
        zone_write: true,
      })

      server = await init()
      const login = async (uid) => {
        const res = await server.inject({
          method: 'POST',
          url: '/session',
          payload: {
            username: `route-deleg-${uid}@g${delegate}.route-deleg.example.com`,
            password: userCase.password,
          },
        })
        return { Authorization: `Bearer ${res.result.session.token}` }
      }
      headers = await login(delegate)
      limitedHeaders = await login(limited)
    })

    after(async () => {
      await cleanup()
      if (server) await server.stop()
      else await Mysql.disconnect()
    })

    it('lists zones delegated whole or in part, and no others', async () => {
      const res = await inject('GET', '/zone')
      assert.equal(res.statusCode, 200)
      const ids = res.result.zone.map((z) => z.id)
      assert.ok(ids.includes(zones.whole))
      assert.ok(ids.includes(zones.partly))
      assert.ok(!ids.includes(zones.private))
      assert.equal(res.result.meta.pagination.total, ids.length)
    })

    it('reads the history of only the delegated records of a zone', async () => {
      for (const [zid, rid] of [
        [zones.partly, records.partly],
        [zones.partly, records.partlyOther],
        [zones.private, records.private],
      ]) {
        await Mysql.execute(
          `INSERT INTO nt_zone_record_log (nt_zone_id, nt_user_id, action, timestamp, nt_zone_record_id,
            name, ttl, type_id, address) VALUES (?, ?, 'added', UNIX_TIMESTAMP(), ?, 'www', 300, 1, '192.0.2.1')`,
          [zid, delegate, rid],
        )
      }
      const partly = await inject('GET', `/log/zone_record?zid=${zones.partly}`)
      assert.equal(partly.statusCode, 200)
      assert.deepEqual(
        partly.result.log.map((e) => e.zrid),
        [records.partly],
      )
      const other = await inject('GET', `/log/zone_record?zid=${zones.partly}&id=${records.partlyOther}`)
      assert.deepEqual(other.result.log, [])
      assert.equal((await inject('GET', `/log/zone_record?zid=${zones.private}`)).statusCode, 404)
    })

    it('lists every record of a whole zone, and only the delegated ones of another', async () => {
      const whole = await inject('GET', `/zone_record?zid=${zones.whole}`)
      assert.deepEqual(
        whole.result.zone_record.map((r) => r.id),
        [records.whole],
      )
      const partly = await inject('GET', `/zone_record?zid=${zones.partly}`)
      assert.deepEqual(
        partly.result.zone_record.map((r) => r.id),
        [records.partly],
      )
      const hidden = await inject('GET', `/zone_record?zid=${zones.private}`)
      assert.deepEqual(hidden.result.zone_record, [])
    })

    it('reads the nameservers of a delegated zone', async () => {
      assert.equal((await inject('GET', `/zone/${zones.partly}/ns`)).statusCode, 200)
    })

    it('edits a zone its delegation allows, but never moves or deletes it', async () => {
      assert.equal((await inject('PUT', `/zone/${zones.whole}`, { description: 'edited' })).statusCode, 200)
      assert.equal((await inject('PUT', `/zone/${zones.whole}`, { gid: delegate })).statusCode, 403)
      assert.equal((await inject('PUT', `/zone/${zones.whole}`, { deleted: true })).statusCode, 403)
      assert.equal((await inject('DELETE', `/zone/${zones.whole}`)).statusCode, 404)
      assert.equal((await inject('PUT', `/zone/${zones.partly}`, { description: 'edited' })).statusCode, 403)
      assert.equal((await inject('PUT', `/zone/${zones.private}`, { description: 'edited' })).statusCode, 404)
    })

    it('adds records where the zone delegation allows it', async () => {
      const record = (zid, key) => ({
        zid,
        owner: `new.${zoneName(key)}.`,
        ttl: 300,
        type: 'A',
        address: '192.0.2.9',
      })
      const added = await inject('POST', '/zone_record', record(zones.whole, 'whole'))
      assert.equal(added.statusCode, 201)
      await ZoneRecord.destroy({ id: added.result.zone_record[0].id })

      assert.equal((await inject('POST', '/zone_record', record(zones.partly, 'partly'))).statusCode, 403)
      assert.equal((await inject('POST', '/zone_record', record(zones.private, 'private'))).statusCode, 404)
    })

    it('edits delegated records, and deletes only what a zone delegation allows', async () => {
      assert.equal((await inject('PUT', `/zone_record/${records.partly}`, { ttl: 600 })).statusCode, 200)
      assert.equal((await inject('PUT', `/zone_record/${records.whole}`, { ttl: 600 })).statusCode, 200)
      assert.equal((await inject('PUT', `/zone_record/${records.partlyOther}`, { ttl: 600 })).statusCode, 404)
      assert.equal((await inject('PUT', `/zone_record/${records.private}`, { ttl: 600 })).statusCode, 404)

      // NicTool 2 deletes a record only through its zone's delegation
      assert.equal((await inject('DELETE', `/zone_record/${records.partly}`)).statusCode, 403)
      assert.equal((await inject('DELETE', `/zone_record/${records.whole}`)).statusCode, 403)
      assert.equal(
        (await inject('PUT', `/zone_record/${records.whole}`, { zid: zones.partly })).statusCode,
        403,
      )
    })

    it("needs the user's own permission as well as the delegation's", async () => {
      const as = (method, url, payload) => server.inject({ method, url, headers: limitedHeaders, payload })
      assert.equal((await as('GET', `/zone_record?zid=${zones.whole}`)).statusCode, 200)
      assert.equal((await as('PUT', `/zone_record/${records.partly}`, { ttl: 900 })).statusCode, 403)
      const record = {
        zid: zones.whole,
        owner: `new.${zoneName('whole')}.`,
        ttl: 300,
        type: 'A',
        address: '192.0.2.9',
      }
      assert.equal((await as('POST', '/zone_record', record)).statusCode, 403)
      assert.equal((await as('PUT', `/zone/${zones.whole}`, { description: 'by limited' })).statusCode, 200)
    })

    it("restores a record only where the zone's delegation allows deleting records", async () => {
      await ZoneRecord.delete({ id: records.whole })
      assert.equal((await inject('PUT', `/zone_record/${records.whole}`, { deleted: false })).statusCode, 403)
      await ZoneRecord.delete({ id: records.whole, deleted: false })
    })
  },
)
