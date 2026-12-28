import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'

import Group from '../lib/group/index.js'
import Nameserver from '../lib/nameserver/index.js'
import Permission from '../lib/permission/index.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import ZoneRecord from '../lib/zone_record/index.js'
import { permFields } from '../lib/permission/fields.js'
import { init } from './index.js'

import nameserverCase from './test/nameserver.json' with { type: 'json' }
import zoneCase from './test/zone.json' with { type: 'json' }

const password = 'Wh@tA-Decent#P6ssw0rd'
const everything = Object.fromEntries(permFields.map((field) => [field, true]))
const nothing = Object.fromEntries(permFields.map((field) => [field, false]))
const grants = (...fields) => ({ ...nothing, ...Object.fromEntries(fields.map((field) => [field, true])) })

const top = 64001
const child = 64002
const sibling = 64003
const powerful = 64004
const empty = 64005
const gone = 64006
const groups = [
  { id: top, parent_gid: 0, ...everything, usable_ns: [64003] },
  { id: child, parent_gid: top, ...nothing },
  { id: sibling, parent_gid: 0, ...everything },
  { id: powerful, parent_gid: top, ...everything },
  { id: empty, parent_gid: top, ...nothing },
  { id: gone, parent_gid: top, ...nothing, deleted: true },
]

const user = (id, name, gid, extra = {}) => ({
  id,
  gid,
  username: name,
  email: `${name}@example.com`,
  password,
  ...extra,
})
const full = user(64011, 'acc-full', top)
const none = user(64012, 'acc-none', top, nothing)
const admin = user(64013, 'acc-admin', top, { ...nothing, is_admin: true })
const staff = user(
  64014,
  'acc-staff',
  top,
  grants('user_write', 'user_create', 'group_write', 'group_create', 'zone_write', 'zonerecord_write'),
)
const below = user(64015, 'acc-below', child)
const outside = user(64016, 'acc-outside', sibling)
const deputy = user(64017, 'acc-deputy', powerful)
const retired = user(64018, 'acc-retired', child, { deleted: true })
const users = [full, none, admin, staff, below, outside, deputy, retired]

// zones, records and nameservers share their group's id
const owners = [top, child, sibling]
const unassigned = { ...nameserverCase, id: 64009, gid: sibling, name: 'ns64009.acc.example.com.' }

let server
const headers = {}
const createdUsers = []
const createdGroups = []

async function destroyUser(id) {
  for (const deleted of [false, true]) {
    const held = await Permission.get({ uid: id, deleted })
    if (held) await Permission.destroy({ id: held.id })
  }
  await User.destroy({ id })
}

async function destroyAll() {
  for (const id of owners) {
    await ZoneRecord.destroy({ zid: id })
    await Zone.destroy({ id })
    await Nameserver.destroy({ id })
  }
  await Nameserver.destroy({ id: unassigned.id })
  createdUsers.length = 0
  for (const id of users.map((u) => u.id)) await destroyUser(id)
  for (const { id: gid } of groups) {
    for (const u of await User.get({ gid })) await destroyUser(u.id)
  }
  for (const id of [...createdGroups.splice(0), ...groups.map((g) => g.id).reverse()])
    await Group.destroy({ id })
}

async function createAll() {
  for (const g of groups) await Group.create({ name: `acc-${g.id}.example.com`, ...g })
  for (const u of users) await User.create(u)
  for (const id of owners) {
    await Nameserver.create({ ...nameserverCase, id, gid: id, name: `ns${id}.acc.example.com.` })
    await Zone.create({ ...zoneCase, id, gid: id, zone: `z${id}.acc.example.com`, nameservers: [id] })
    await ZoneRecord.create({
      id,
      zid: id,
      owner: `www.z${id}.acc.example.com.`,
      ttl: 300,
      type: 'A',
      address: '203.0.113.1',
    })
  }
  await Nameserver.create(unassigned)
}

const call = (as, method, url, payload) =>
  server.inject({ method, url, headers: headers[as.username], ...(payload ? { payload } : {}) })

async function status(as, method, url, payload) {
  return (await call(as, method, url, payload)).statusCode
}

before(async () => {
  await destroyAll()
  await createAll()
  server = await init()
  for (const u of users.filter((u) => !u.deleted)) {
    const res = await server.inject({
      method: 'POST',
      url: '/session',
      payload: { username: `${u.username}@acc-${u.gid}.example.com`, password },
    })
    assert.equal(res.statusCode, 200)
    headers[u.username] = { Authorization: `Bearer ${res.result.session.token}` }
  }
})

after(async () => {
  await destroyAll()
  await server.stop()
})

const newZone = (gid, extra) => {
  const zone = { ...zoneCase, gid, zone: 'new.acc.example.com', ...extra }
  delete zone.id
  return zone
}
const newNameserver = (gid) => {
  const ns = { ...nameserverCase, gid, name: 'new.acc.example.com.' }
  delete ns.id
  return ns
}
const newRecord = (zid) => ({
  zid,
  owner: 'new.acc.example.com.',
  ttl: 300,
  type: 'A',
  address: '203.0.113.2',
})
const newUser = (gid, username, extra) => ({ gid, username, email: 'new@example.com', password, ...extra })

const writes = (id, uid) => [
  ['POST', '/zone', newZone(id)],
  ['PUT', `/zone/${id}`, { description: 'x' }],
  ['PUT', `/zone/${id}`, { deleted: true }],
  ['DELETE', `/zone/${id}`],
  ['POST', '/zone_record', newRecord(id)],
  ['PUT', `/zone_record/${id}`, { ttl: 301 }],
  ['PUT', `/zone_record/${id}`, { deleted: true }],
  ['DELETE', `/zone_record/${id}`],
  ['POST', '/nameserver', newNameserver(id)],
  ['PUT', `/nameserver/${id}`, { ttl: 301 }],
  ['PUT', `/nameserver/${id}`, { deleted: true }],
  ['DELETE', `/nameserver/${id}`],
  ['POST', '/user', newUser(id, 'acc-new')],
  ['PUT', `/user/${uid}`, { first_name: 'X' }],
  ['PUT', `/user/${uid}`, { deleted: true }],
  ['DELETE', `/user/${uid}`],
  ['POST', '/group', { name: 'new.acc.example.com', parent_gid: id }],
  ['PUT', `/group/${id}`, { name: 'renamed.acc.example.com' }],
  ['PUT', `/group/${id}`, { deleted: true }],
  ['DELETE', `/group/${id}`],
  ['POST', '/permission', { user: { id: uid }, zone: { create: true } }],
  ['POST', '/permission', { group: { id }, zone: { create: true } }],
]

describe('writes', () => {
  for (const [method, url, payload] of writes(sibling, outside.id)) {
    it(`${method} ${url} ${Object.keys(payload ?? {})} is not found outside the caller's groups`, async () => {
      assert.equal(await status(full, method, url, payload), 404)
    })
  }

  for (const as of [none, admin]) {
    for (const [method, url, payload] of writes(child, below.id)) {
      it(`${method} ${url} ${Object.keys(payload ?? {})} is refused to ${as.username}`, async () => {
        assert.equal(await status(as, method, url, payload), 403)
      })
    }
  }

  it('answer alike for a missing row and one out of reach', async () => {
    for (const type of ['zone', 'nameserver', 'user', 'group']) {
      const id = type === 'user' ? outside.id : sibling
      const far = await call(full, 'DELETE', `/${type}/${id}`)
      const missing = await call(full, 'DELETE', `/${type}/64999`)
      assert.equal(missing.statusCode, far.statusCode)
      assert.equal(missing.result.message?.replace('64999', id), far.result.message)
    }
  })

  it('refuse an id of 0', async () => {
    for (const type of ['zone', 'nameserver', 'user', 'group']) {
      assert.equal(await status(full, 'PUT', `/${type}/0`, { deleted: true }), 404)
    }
  })

  it('reach up to no parent group', async () => {
    for (const [method, url, payload] of writes(top, full.id)) {
      assert.equal(await status(below, method, url, payload), 404, `${method} ${url}`)
    }
  })

  it('read permissions as they are now', async () => {
    const write = () => status(below, 'PUT', `/zone/${child}`, { description: 'now' })
    assert.equal(await write(), 403)
    await Group.put({ id: child, zone_write: true })
    assert.equal(await write(), 200)
    await Group.put({ id: child, zone_write: false })
    assert.equal(await write(), 403)
  })

  it('need the delete permission to restore', async () => {
    assert.equal(await status(staff, 'PUT', `/user/${retired.id}`, { deleted: false }), 403)
    assert.equal(await status(staff, 'PUT', `/group/${gone}`, { deleted: false }), 403)
    await Zone.delete({ id: child })
    assert.equal(await status(staff, 'PUT', `/zone/${child}`, { deleted: false }), 403)
    assert.equal(await status(full, 'PUT', `/zone/${child}`, { deleted: false }), 200)
  })

  it('need the destination in reach to move', async () => {
    for (const [url, payload] of [
      [`/zone/${child}`, { gid: sibling }],
      [`/nameserver/${child}`, { gid: sibling }],
      [`/user/${below.id}`, { gid: sibling }],
      [`/group/${child}`, { parent_gid: sibling }],
      [`/group/${child}`, { parent_gid: 0 }],
      [`/zone_record/${child}`, { zid: sibling }],
    ]) {
      assert.equal(await status(full, 'PUT', url, payload), 404, url)
    }
    assert.equal(await status(staff, 'PUT', `/zone_record/${child}`, { zid: top }), 403)
  })

  it('refuse a deleted account its live session', async () => {
    await User.put({ id: outside.id, deleted: true })
    assert.equal(await status(outside, 'GET', '/zone'), 401)
    await User.put({ id: outside.id, deleted: false })
    assert.equal(await status(outside, 'GET', '/zone'), 200)
  })
})

describe('deleting a group', () => {
  it('is refused while it holds anything, however it is asked', async () => {
    for (const [method, payload] of [['DELETE'], ['PUT', { deleted: true }]]) {
      const zones = await call(full, method, `/group/${child}`, payload)
      assert.equal(zones.statusCode, 409, method)
      assert.match(zones.result.error, /active zones/)
      const held = await call(full, method, `/group/${powerful}`, payload)
      assert.equal(held.statusCode, 409, method)
      assert.match(held.result.error, /active users/)
    }
    assert.equal(await status(full, 'PUT', `/group/${empty}`, { deleted: true }), 200)
    assert.equal(await status(full, 'PUT', `/group/${empty}`, { deleted: false }), 200)
  })
})

describe('a deleted group', () => {
  it("ends its users' sessions", async () => {
    await Group.put({ id: powerful, deleted: true })
    const during = await status(deputy, 'GET', '/zone')
    await Group.put({ id: powerful, deleted: false })
    assert.equal(during, 401)
    assert.equal(await status(deputy, 'GET', '/zone'), 200)
  })
})

describe('reads', () => {
  const ids = async (as, url, key) => {
    const res = await call(as, 'GET', url)
    assert.equal(res.statusCode, 200, url)
    return res.result[key].map((row) => row.id).filter((id) => id > 64000 && id < 64999)
  }

  it('list only what is in reach', async () => {
    assert.deepEqual((await ids(none, '/zone', 'zone')).sort(), [top, child])
    assert.deepEqual((await ids(none, '/zone_record', 'zone_record')).sort(), [top, child])
    assert.deepEqual(await ids(below, '/zone', 'zone'), [child])
    assert.deepEqual(await ids(below, '/zone_record', 'zone_record'), [child])
    assert.deepEqual(await ids(below, '/group', 'group'), [child])
    assert.deepEqual(await ids(below, '/user', 'user'), [below.id])
    assert.deepEqual(await ids(below, '/nameserver', 'nameserver'), [child])
  })

  it('count only what is in reach', async () => {
    for (const url of ['/zone', '/zone_record']) {
      const { result } = await call(below, 'GET', url)
      assert.equal(result.meta.pagination.total, 1, url)
      assert.equal(result.meta.pagination.filtered, 1, url)
    }
  })

  it("include the group's usable nameservers", async () => {
    const seen = await ids(none, '/nameserver', 'nameserver')
    assert.deepEqual(seen.sort(), [top, child, sibling])
    assert.equal(await status(full, 'PUT', `/nameserver/${sibling}`, { ttl: 9 }), 404)
  })

  it("leave out a usable nameserver's settings", async () => {
    const transport = { type: 'axfr', tsigKey: 'acc-key' }
    await Nameserver.put({ id: sibling, transport })
    const read = async (as) => (await call(as, 'GET', `/nameserver/${sibling}`)).result.nameserver[0]
    assert.equal((await read(outside)).transport.tsigKey, 'acc-key')
    const seen = await read(none)
    assert.equal(seen.name, `ns${sibling}.acc.example.com.`)
    for (const key of [
      'transport',
      'publisher',
      'dnssec',
      'listen',
      'remote_login',
      'logdir',
      'datadir',
      'export',
    ]) {
      assert.equal(seen[key], undefined, key)
    }
  })

  it('show nameserver keys and logins only with nameserver_write', async () => {
    const settings = { transport: { type: 'axfr', tsigKey: 'acc-key' }, publisher: { type: 'none' } }
    await Nameserver.put({ id: child, ...settings })
    for (const [as, shown] of [
      [full, true],
      [none, false],
    ]) {
      for (const url of [`/nameserver/${child}`, '/nameserver']) {
        const ns = (await call(as, 'GET', url)).result.nameserver.find((row) => row.id === child)
        assert.equal(ns.transport !== undefined, shown, `${as.username} ${url}`)
        assert.equal(ns.publisher !== undefined, shown, `${as.username} ${url}`)
        assert.equal(ns.type, nameserverCase.type)
      }
    }

    await User.put({ id: below.id, nameserver_create: true, nameserver_delete: true })
    const created = await call(below, 'POST', '/nameserver', { ...newNameserver(child), ...settings })
    const [made] = created.result.nameserver
    const removed = await call(below, 'DELETE', `/nameserver/${made.id}`)
    const restored = await call(below, 'PUT', `/nameserver/${made.id}`, { deleted: false })
    await Nameserver.destroy({ id: made.id })
    await User.put({ id: below.id, inherit_group_permissions: true })
    assert.deepEqual([created.statusCode, removed.statusCode, restored.statusCode], [201, 200, 200])
    assert.equal(made.transport, undefined)
    assert.equal(removed.result.nameserver[0].transport, undefined)
    assert.equal(restored.result.nameserver[0].transport, undefined)
    assert.equal(restored.result.nameserver[0].publisher, undefined)
  })

  it('answer for an object out of reach as for a missing one', async () => {
    for (const path of [
      '/zone/ID',
      '/zone/ID/ns',
      '/zone_record/ID',
      '/zone_record?zid=ID',
      '/zone?gid=ID',
      '/nameserver/ID',
      '/nameserver?gid=ID',
      '/group/ID',
      '/group?parent_gid=ID',
      '/user?gid=ID',
      '/user/ID',
    ]) {
      const id = path === '/user/ID' ? outside.id : sibling
      const far = await call(below, 'GET', path.replace('ID', id))
      const missing = await call(below, 'GET', path.replace('ID', 64999))
      assert.equal(far.statusCode, missing.statusCode, path)
      assert.deepEqual(far.result, missing.result, path)
    }
  })

  it('show a permission only with its user or group', async () => {
    const own = await Permission.get({ uid: none.id })
    const theirs = await Permission.get({ gid: sibling })
    assert.ok((await call(full, 'GET', `/permission/${own.id}`)).result.permission)
    assert.equal((await call(below, 'GET', `/permission/${own.id}`)).result.permission, undefined)
    assert.equal((await call(full, 'GET', `/permission/${theirs.id}`)).result.permission, undefined)
    assert.equal(await status(full, 'DELETE', `/permission/${theirs.id}`), 404)
  })
})

describe('yourself and your own group', () => {
  it('editing yourself needs self_write', async () => {
    assert.equal(await status(staff, 'PUT', `/user/${staff.id}`, { first_name: 'Me' }), 403)
    assert.equal(await status(full, 'PUT', `/user/${full.id}`, { first_name: 'Me' }), 200)
  })

  it("can't be deleted, moved or granted to", async () => {
    const url = `/user/${full.id}`
    assert.equal(await status(full, 'DELETE', url), 403)
    for (const payload of [
      { deleted: true },
      { gid: child },
      { zone_create: false },
      { inherit_group_permissions: false },
    ]) {
      assert.equal(await status(full, 'PUT', url, payload), 403, JSON.stringify(payload))
    }
    const granted = { user: { id: full.id }, zone: { create: true } }
    assert.equal(await status(full, 'POST', '/permission', granted), 403)
    assert.equal(await Permission.get({ uid: full.id }), undefined)
  })

  it("can't switch between their own permissions and the same ones from the group", async () => {
    await User.put({ id: deputy.id, ...everything })
    const follow = await status(deputy, 'PUT', `/user/${deputy.id}`, { inherit_group_permissions: true })
    await User.put({ id: deputy.id, inherit_group_permissions: true })
    assert.equal(follow, 403)
  })

  it('unchanged values can be sent back', async () => {
    const payload = { gid: top, zone_create: true, inherit_group_permissions: true, first_name: 'Same' }
    assert.equal(await status(full, 'PUT', `/user/${full.id}`, payload), 200)
  })

  it("can't change or delete the group", async () => {
    assert.equal(await status(full, 'PUT', `/group/${top}`, { name: 'mine.example.com' }), 403)
    assert.equal(await status(full, 'DELETE', `/group/${top}`), 403)
    const held = await Permission.get({ gid: top })
    assert.equal(await status(full, 'DELETE', `/permission/${held.id}`), 403)
  })

  it('a user with no permissions can read their own row', async () => {
    const res = await call(admin, 'GET', `/user/${admin.id}`)
    assert.equal(res.statusCode, 200)
    assert.equal(res.result.user[0].is_admin, true)
  })
})

describe('granting', () => {
  const effective = async (id) => (await User.get({ id }))[0].permissions

  beforeEach(async () => {
    for (const id of createdUsers.splice(0)) await destroyUser(id)
    await User.put({ id: below.id, gid: child, inherit_group_permissions: true })
  })

  async function create(as, payload) {
    const res = await call(as, 'POST', '/user', payload)
    if (res.statusCode === 201) createdUsers.push(res.result.user[0].id)
    return res
  }

  it('a user is limited to what the editor holds', async () => {
    const url = `/user/${below.id}`
    const refused = await call(staff, 'PUT', url, { zone_write: true, zone_delete: true })
    assert.equal(refused.statusCode, 403)
    assert.match(refused.result.message, /zone_delete/)
    assert.equal((await effective(below.id)).zone.write, false)

    assert.equal(await status(staff, 'PUT', url, { zone_write: true }), 200)
    assert.equal((await effective(below.id)).zone.write, true)
  })

  it('a user counts a removal too', async () => {
    await User.put({ id: below.id, zone_delete: true })
    const url = `/user/${below.id}`
    assert.equal(await status(staff, 'PUT', url, { zone_delete: false }), 403)
    assert.equal(await status(staff, 'PUT', url, { inherit_group_permissions: true }), 403)
    const { id } = await Permission.get({ uid: below.id })
    assert.equal(await status(staff, 'DELETE', `/permission/${id}`), 403)
    assert.equal((await effective(below.id)).zone.delete, true)
    assert.equal(await status(full, 'DELETE', `/permission/${id}`), 200)
    assert.equal((await effective(below.id)).zone.delete, false)
  })

  it('a new or moved user counts what the group gives them', async () => {
    assert.equal((await create(staff, newUser(powerful, 'acc-new-1'))).statusCode, 403)
    assert.equal(await status(staff, 'PUT', `/user/${below.id}`, { gid: powerful }), 403)
    const explicit = newUser(powerful, 'acc-new-2', { inherit_group_permissions: false, zone_write: true })
    assert.equal((await create(staff, explicit)).statusCode, 201)
    assert.equal((await create(staff, newUser(child, 'acc-new-3'))).statusCode, 201)
    assert.equal((await create(full, newUser(powerful, 'acc-new-4'))).statusCode, 201)
  })

  it('switching off inheritance counts what it takes away', async () => {
    const url = `/user/${deputy.id}`
    assert.equal(await status(staff, 'PUT', url, { inherit_group_permissions: false }), 403)
    assert.equal(await status(staff, 'PUT', url, { zone_write: true }), 403)
    assert.equal((await effective(deputy.id)).zone.delete, true)
  })

  it('POST /permission is limited the same way', async () => {
    const grant = (as, target, zone) => call(as, 'POST', '/permission', { ...target, inherit: false, zone })
    const target = { user: { id: below.id } }
    assert.equal((await grant(staff, target, { delete: true })).statusCode, 403)
    assert.equal(await Permission.get({ uid: below.id }), undefined)
    assert.equal((await grant(staff, target, { write: true })).statusCode, 201)
    assert.equal((await effective(below.id)).zone.write, true)
  })

  it('POST /permission takes user 0 for a group permission, as v2 stores it', async () => {
    const payload = { user: { id: 0 }, group: { id: sibling }, zone: { create: true } }
    assert.equal(await status(full, 'POST', '/permission', payload), 404)

    await Permission.destroy({ id: (await Permission.get({ gid: empty })).id })
    payload.group.id = empty
    assert.equal(await status(full, 'POST', '/permission', payload), 201)
    assert.equal((await Permission.get({ gid: empty })).zone.create, true)
  })

  it('POST /permission refuses group 0', async () => {
    for (const payload of [{ group: { id: 0 } }, { user: { id: 0 }, group: { id: 0 } }]) {
      assert.equal(await status(none, 'POST', '/permission', { ...payload, zone: { create: true } }), 404)
    }
    assert.equal(await status(none, 'POST', '/permission', { user: { id: 0 } }), 400)
    assert.equal(await Permission.get({ gid: 0 }), undefined)
  })

  it('a group is limited to what the editor holds', async () => {
    const url = `/group/${child}`
    assert.equal(await status(staff, 'PUT', url, { zone_delete: true }), 403)
    assert.equal(await status(staff, 'PUT', url, { zone_write: true }), 200)
    assert.equal(await status(staff, 'PUT', url, { zone_write: false, zone_delete: false }), 200)

    const name = 'granted.acc.example.com'
    const post = (extra) => call(staff, 'POST', '/group', { name, parent_gid: top, ...extra })
    assert.equal((await post({ zone_delete: true })).statusCode, 403)
    const created = await post({ zone_write: true })
    assert.equal(created.statusCode, 201)
    createdGroups.push(created.result.group[0].id)
  })

  it('a top-level group is out of reach', async () => {
    assert.equal(await status(full, 'POST', '/group', { name: 'root.acc.example.com' }), 404)
  })
})

describe('nameservers', () => {
  it('on a zone must be in reach or usable', async () => {
    const put = (nameservers) => status(full, 'PUT', `/zone/${child}`, { nameservers })
    assert.equal(await put([child, unassigned.id]), 403)
    assert.equal(await put([child, sibling]), 200)
    assert.equal(await status(full, 'POST', '/zone', newZone(top, { nameservers: [unassigned.id] })), 403)
  })

  it('already on a zone can stay', async () => {
    await Zone.put({ id: child, nameservers: [unassigned.id] })
    const put = (nameservers) => status(full, 'PUT', `/zone/${child}`, { nameservers })
    assert.equal(await put([unassigned.id, child]), 200)
    assert.equal(await put([child]), 200)
    assert.equal(await put([unassigned.id]), 403)
  })

  it("on a group's usable list must be in reach or usable", async () => {
    const put = (usable_ns) => status(full, 'PUT', `/group/${child}`, { usable_ns })
    assert.equal(await put([unassigned.id]), 403)
    assert.equal(await put([64998]), 400)
    assert.equal(await put([top, sibling]), 200)
    assert.equal(await put([]), 200)
  })

  it('come from the group for a user with permissions of their own', async () => {
    const { nameserver } = await Permission.getEffective(staff.id)
    assert.deepEqual(nameserver.usable.map(Number), [sibling])
    assert.deepEqual((await User.get({ id: staff.id }))[0].permissions.nameserver.usable.map(Number), [
      sibling,
    ])
  })
})
