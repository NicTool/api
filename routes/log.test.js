import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { init } from './index.js'
import { storeType } from '../lib/config.js'
import Group from '../lib/group/index.js'
import Log from '../lib/log/index.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import ZoneRecord from '../lib/zone_record/index.js'

import groupCase from './test/group.json' with { type: 'json' }
import userCase from './test/user.json' with { type: 'json' }
import zoneCase from './test/zone.json' with { type: 'json' }

const gid = 5120
const subGid = 5121
const zoneName = 'route-log.example.com'
let server
let headers
let zid
let zrid

async function cleanup() {
  for (const z of [
    ...(await Zone.get({ zone: zoneName })),
    ...(await Zone.get({ zone: zoneName, deleted: true })),
  ]) {
    await ZoneRecord.destroy({ zid: z.id })
    await Zone.destroy({ id: z.id })
  }
  await User.destroy({ id: gid })
  await Group.destroy({ id: subGid })
  await Group.destroy({ id: gid })
}

const inject = (method, url, payload) => server.inject({ method, url, headers, payload })

// the newest entry for this object, with the detail row it points to
async function lastEntry(object, id) {
  const entries = await Log.find('user_global_log', { nt_user_id: gid, object, object_id: id })
  const entry = entries.at(-1)
  const [detail] = await Log.find(`${object}_log`, { [`nt_${object}_log_id`]: entry.log_entry_id })
  return { entry, detail, count: entries.length }
}

describe('change history', { skip: storeType() !== 'mysql' && 'history is kept only on MySQL' }, () => {
  before(async () => {
    await cleanup()
    await Group.create({ ...groupCase, id: gid, name: 'route-log.example.com' })
    await Group.create({ ...groupCase, id: subGid, parent_gid: gid, name: 'sub.route-log.example.com' })
    await User.create({
      ...userCase,
      id: gid,
      gid,
      email: 'route-log@example.com',
      username: `route-log-${gid}`,
    })
    server = await init()
    const res = await server.inject({
      method: 'POST',
      url: '/session',
      payload: { username: `route-log-${gid}@route-log.example.com`, password: userCase.password },
    })
    headers = { Authorization: `Bearer ${res.result.session.token}` }
  })

  after(async () => {
    await cleanup()
    if (server) await server.stop()
    else await ZoneRecord.disconnect()
  })

  it('logs a new zone', async () => {
    const zone = { ...zoneCase }
    delete zone.id
    const res = await inject('POST', '/zone', { ...zone, gid, zone: zoneName, nameservers: [] })
    assert.equal(res.statusCode, 201)
    zid = res.result.zone[0].id

    const { entry, detail } = await lastEntry('zone', zid)
    assert.deepEqual([entry.action, entry.title, entry.description], ['added', zoneName, 'creation'])
    assert.deepEqual([detail.zone, detail.nt_group_id, detail.nt_user_id], [zoneName, gid, gid])
  })

  it('logs what an edit changed', async () => {
    const res = await inject('PUT', `/zone/${zid}`, { mailaddr: 'hostmaster.route-log.example.com.' })
    assert.equal(res.statusCode, 200)

    const { entry, detail } = await lastEntry('zone', zid)
    assert.equal(entry.action, 'modified')
    assert.match(
      entry.description,
      /changed mailaddr from 'route-master.example.com.' to 'hostmaster.route-log.example.com.'/,
    )
    assert.equal(detail.mailaddr, 'hostmaster.route-log.example.com.')
  })

  it('logs a move between groups', async () => {
    const res = await inject('PUT', `/zone/${zid}`, { gid: subGid })
    assert.equal(res.statusCode, 200)

    const entries = await Log.find('user_global_log', { nt_user_id: gid, object: 'zone', object_id: zid })
    assert.ok(
      entries.some(
        (e) =>
          e.action === 'moved' &&
          e.description === 'moved from route-log.example.com to sub.route-log.example.com',
      ),
    )
  })

  it('logs a new record', async () => {
    const res = await inject('POST', '/zone_record', {
      zid,
      owner: `www.${zoneName}.`,
      ttl: 300,
      type: 'A',
      address: '192.0.2.1',
    })
    assert.equal(res.statusCode, 201)
    zrid = res.result.zone_record[0].id

    const { entry, detail } = await lastEntry('zone_record', zrid)
    assert.deepEqual(
      [entry.action, entry.title, entry.description],
      ['added', `www.${zoneName}.`, 'initial creation'],
    )
    assert.deepEqual([detail.nt_zone_id, detail.address, detail.type_id], [zid, '192.0.2.1', 1])
  })

  it('logs a record edit, and not an edit that changed nothing', async () => {
    assert.equal((await inject('PUT', `/zone_record/${zrid}`, { address: '192.0.2.2' })).statusCode, 200)
    const edited = await lastEntry('zone_record', zrid)
    assert.equal(edited.entry.action, 'modified')
    assert.equal(edited.entry.description, "changed address from '192.0.2.1' to '192.0.2.2'")
    assert.equal(edited.detail.address, '192.0.2.2')

    assert.equal((await inject('PUT', `/zone_record/${zrid}`, { address: '192.0.2.2' })).statusCode, 200)
    assert.equal((await lastEntry('zone_record', zrid)).count, edited.count)
  })

  it('logs a deleted record', async () => {
    assert.equal((await inject('DELETE', `/zone_record/${zrid}`)).statusCode, 200)
    const { entry } = await lastEntry('zone_record', zrid)
    assert.deepEqual([entry.action, entry.description], ['deleted', `deleted record from ${zoneName}`])
  })

  it('logs a deleted zone', async () => {
    assert.equal((await inject('DELETE', `/zone/${zid}`)).statusCode, 200)
    const { entry } = await lastEntry('zone', zid)
    assert.deepEqual([entry.action, entry.description], ['deleted', 'deleted zone'])
  })
})

describe('change history on a file store', { skip: storeType() === 'mysql' }, () => {
  it('is not kept', async () => {
    await Log.zone(1, { zone: { id: 1, gid: 1, zone: 'nolog.example.com' } })
    assert.deepEqual(await Log.find('user_global_log'), [])
  })
})
