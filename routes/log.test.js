import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { init } from './index.js'
import { storeType } from '../lib/config.js'
import Group from '../lib/group/index.js'
import Log from '../lib/log/index.js'
import Mysql from '../lib/mysql.js'
import Nameserver from '../lib/nameserver/index.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import ZoneRecord from '../lib/zone_record/index.js'

import groupCase from './test/group.json' with { type: 'json' }
import userCase from './test/user.json' with { type: 'json' }
import nameserverCase from './test/nameserver.json' with { type: 'json' }
import zoneCase from './test/zone.json' with { type: 'json' }

const gid = 5120
const subGid = 5121
const zoneName = 'route-log.example.com'
let server
let headers
let zid
let zrid
const created = { group: [], user: [], nameserver: [] }

async function cleanup() {
  for (const z of [
    ...(await Zone.get({ zone: zoneName })),
    ...(await Zone.get({ zone: zoneName, deleted: true })),
  ]) {
    await ZoneRecord.destroy({ zid: z.id })
    await Zone.destroy({ id: z.id })
  }
  for (const id of created.nameserver) await Nameserver.destroy({ id })
  for (const id of created.user) await User.destroy({ id })
  for (const id of created.group) await Group.destroy({ id })
  for (const ns of [
    ...(await Nameserver.get({ name: 'log.ns.example.com.' })),
    ...(await Nameserver.get({ name: 'log.ns.example.com.', deleted: true })),
  ]) {
    await Nameserver.destroy({ id: ns.id })
  }
  for (const username of ['route-log-new']) {
    for (const u of [...(await User.get({ username })), ...(await User.get({ username, deleted: true }))]) {
      await User.destroy({ id: u.id })
    }
  }
  await User.destroy({ id: gid })
  await Group.destroy({ id: subGid })
  await Group.destroy({ id: gid })
}

function withoutId(fixture) {
  const copy = { ...fixture }
  delete copy.id
  return copy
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
    const zone = withoutId(zoneCase)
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

  it('logs a group through its life', async () => {
    const group = withoutId(groupCase)
    const res = await inject('POST', '/group', {
      ...group,
      parent_gid: gid,
      name: 'new.route-log.example.com',
    })
    assert.equal(res.statusCode, 201)
    const id = res.result.group[0].id
    created.group.push(id)

    const added = await lastEntry('group', id)
    assert.deepEqual(
      [added.entry.action, added.entry.title, added.entry.description],
      ['added', 'new.route-log.example.com', 'initial creation'],
    )
    assert.deepEqual([added.detail.nt_group_id, added.detail.modified_group_id], [gid, id])

    await inject('PUT', `/group/${id}`, { name: 'renamed.route-log.example.com' })
    assert.equal(
      (await lastEntry('group', id)).entry.description,
      "changed name from 'new.route-log.example.com' to 'renamed.route-log.example.com'",
    )

    await inject('PUT', `/group/${id}`, { parent_gid: subGid })
    const moved = await lastEntry('group', id)
    assert.deepEqual(
      [moved.entry.action, moved.entry.description],
      ['moved', 'moved from route-log.example.com to sub.route-log.example.com'],
    )

    assert.equal((await inject('DELETE', `/group/${id}`)).statusCode, 200)
    const deleted = await lastEntry('group', id)
    assert.deepEqual([deleted.entry.action, deleted.entry.description], ['deleted', 'deleted group'])
  })

  it('logs a user through its life, without the password', async () => {
    const user = withoutId(userCase)
    delete user.deleted
    const res = await inject('POST', '/user', {
      ...user,
      gid,
      username: 'route-log-new',
      email: 'route-log-new@example.com',
    })
    assert.equal(res.statusCode, 201)
    const id = res.result.user[0].id
    created.user.push(id)

    const added = await lastEntry('user', id)
    assert.deepEqual(
      [added.entry.action, added.entry.title, added.entry.description],
      ['added', 'route-log-new', 'initial user creation'],
    )
    assert.deepEqual([added.detail.modified_user_id, added.detail.nt_group_id], [id, gid])
    assert.equal(added.detail.password, null)

    const put = await inject('PUT', `/user/${id}`, {
      first_name: 'Changed',
      password: 'An0ther#Decent-Passw0rd',
      current_password: userCase.password,
    })
    assert.equal(put.statusCode, 200, put.payload)
    const edited = await lastEntry('user', id)
    assert.equal(edited.entry.description, "changed first_name from 'Route' to 'Changed', changed password")
    assert.equal(edited.detail.password, null)

    await inject('PUT', `/user/${id}`, { gid: subGid })
    assert.equal(
      (await lastEntry('user', id)).entry.description,
      'moved from route-log.example.com to sub.route-log.example.com',
    )

    assert.equal((await inject('DELETE', `/user/${id}`)).statusCode, 200)
    const deleted = await lastEntry('user', id)
    assert.deepEqual([deleted.entry.action, deleted.entry.description], ['deleted', 'deleted user'])
  })

  it('logs a nameserver through its life', async () => {
    const ns = withoutId(nameserverCase)
    const res = await inject('POST', '/nameserver', { ...ns, gid, name: 'log.ns.example.com.' })
    assert.equal(res.statusCode, 201)
    const id = res.result.nameserver[0].id
    created.nameserver.push(id)

    const added = await lastEntry('nameserver', id)
    assert.deepEqual(
      [added.entry.action, added.entry.title, added.entry.description],
      ['added', 'log.ns.example.com.', 'initial nameserver creation'],
    )
    assert.ok(Number.isInteger(added.detail.export_type_id))
    assert.equal(added.detail.address, '2.3.4.5')

    await inject('PUT', `/nameserver/${id}`, { address: '2.3.4.6' })
    assert.equal(
      (await lastEntry('nameserver', id)).entry.description,
      "changed address from '2.3.4.5' to '2.3.4.6'",
    )

    assert.equal((await inject('DELETE', `/nameserver/${id}`)).statusCode, 200)
    const deleted = await lastEntry('nameserver', id)
    assert.deepEqual([deleted.entry.action, deleted.entry.description], ['deleted', 'deleted nameserver'])
  })

  it('reads the global log, newest first and a page at a time', async () => {
    const res = await inject('GET', `/log?uid=${gid}&limit=3`)
    assert.equal(res.statusCode, 200)
    const { log, meta } = res.result
    assert.equal(log.length, 3)
    assert.ok(meta.pagination.total > 3)
    assert.ok(log.every((e) => e.user === `route-log-${gid}` && e.group_name === 'route-log.example.com'))
    assert.ok(log[0].id > log[1].id && log[1].id > log[2].id)

    const next = await inject('GET', `/log?uid=${gid}&limit=3&offset=3`)
    assert.ok(next.result.log[0].id < log[2].id)
  })

  it("reads a zone's history across the groups it moved through", async () => {
    const res = await inject('GET', `/log/zone?search=${zoneName}&exact_match=true&sort_dir=asc`)
    assert.equal(res.statusCode, 200)
    const actions = res.result.log.map((e) => e.action)
    assert.deepEqual([actions[0], actions.at(-1)], ['added', 'deleted'])
    assert.ok(actions.includes('moved'))
    assert.ok(res.result.log.every((e) => e.zid === zid))

    const sub = await inject('GET', `/log/zone?gid=${subGid}&search=${zoneName}&exact_match=true`)
    assert.ok(sub.result.log.length < res.result.log.length)
  })

  it("reads a zone's record history in the API's field names", async () => {
    const res = await inject('GET', `/log/zone_record?zid=${zid}&sort_dir=asc`)
    assert.equal(res.statusCode, 200)
    const [added] = res.result.log
    assert.deepEqual(
      [added.action, added.zrid, added.owner, added.type, added.address],
      ['added', zrid, `www.${zoneName}.`, 'A', '192.0.2.1'],
    )
    assert.deepEqual(
      res.result.log.map((e) => e.action),
      ['added', 'modified', 'deleted'],
    )
  })

  it("leaves out its users' changes to groups it doesn't cover", async () => {
    // as a user moved here from group 1 would have left behind
    await Mysql.execute(
      `INSERT INTO nt_user_global_log (nt_user_id, timestamp, action, object, object_id, log_entry_id, title)
        VALUES (?, UNIX_TIMESTAMP(), 'modified', 'group', 1, 0, 'elsewhere')`,
      [gid],
    )
    const res = await inject('GET', `/log?uid=${gid}&limit=1000`)
    assert.equal(res.statusCode, 200)
    assert.ok(res.result.log.length > 0)
    assert.ok(!res.result.log.some((e) => e.title === 'elsewhere'))
  })

  it("shows nothing of a group or zone it doesn't cover", async () => {
    const res = await inject('GET', '/log/zone?gid=1')
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.result.log, [])
    assert.equal((await inject('GET', '/log/zone_record?zid=4294967')).statusCode, 404)
  })
})

describe('change history on a file store', { skip: storeType() === 'mysql' }, () => {
  it('is not served', async () => {
    server = await init()
    try {
      const res = await server.inject({
        method: 'POST',
        url: '/session',
        payload: { username: `${userCase.username}@${groupCase.name}`, password: userCase.password },
      })
      const auth = { Authorization: `Bearer ${res.result.session.token}` }
      const get = await server.inject({ method: 'GET', url: '/log', headers: auth })
      assert.equal(get.statusCode, 501)
    } finally {
      await server.stop()
    }
  })

  it('is not kept', async () => {
    assert.equal(Log.kept, false)
    await Log.zone(1, { zone: { id: 1, gid: 1, zone: 'nolog.example.com' } })
    assert.deepEqual(await Log.find('user_global_log'), [])
  })
})
