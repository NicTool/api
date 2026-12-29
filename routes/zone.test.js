import assert from 'node:assert/strict'
import { describe, it, before, after } from 'node:test'

import { init } from './index.js'
import Group from '../lib/group/index.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import Nameserver from '../lib/nameserver/index.js'

import groupCase from './test/group.json' with { type: 'json' }
import userCase from './test/user.json' with { type: 'json' }
import nsCase from './test/zone.json' with { type: 'json' }
import nameserverCase from './test/nameserver.json' with { type: 'json' }

let server
let case2Id

const subGroup = { id: 4090, parent_gid: groupCase.id, name: 'sub.route.example.com' }
const subZone = { ...nsCase, id: 4091, gid: subGroup.id, zone: 'sub.route.example.com' }
const nsLow = { ...nameserverCase, id: 4086, name: 'low.route.example.com.' }
const nsHigh = { ...nameserverCase, id: 4087, name: 'high.route.example.com.', ttl: 900 }
const nsGone = { ...nameserverCase, id: 4085, name: 'gone.route.example.com.' }
const assignedZone = { ...nsCase, gid: subGroup.id, zone: 'assigned.route.example.com.' }
delete assignedZone.id
let assignedId

before(async () => {
  for (const deleted of [false, true]) {
    for (const z of await Zone.get({ zone: 'route2.example.com', deleted })) await Zone.destroy({ id: z.id })
  }
  await Zone.destroy({ id: nsCase.id })
  await Zone.destroy({ id: subZone.id })
  // Destroy the subgroup before recreating it: a lingering row would make
  // Group.create early-return and skip addToSubgroups, leaving the
  // nt_group_subgroups closure row (and thus the include_subgroups query) empty.
  await Group.destroy({ id: subGroup.id })
  await Group.create(groupCase, { ifExists: 'return' })
  await User.create(userCase, { ifExists: 'return' })
  await Zone.create(nsCase, { ifExists: 'return' })
  await Group.create(subGroup)
  await Zone.create(subZone)
  for (const ns of [nsLow, nsHigh, nsGone]) {
    await Nameserver.destroy({ id: ns.id })
    await Nameserver.create(ns)
  }
  await Nameserver.delete({ id: nsGone.id })
  server = await init()
})

after(async () => {
  if (case2Id) await Zone.destroy({ id: case2Id })
  if (assignedId) await Zone.destroy({ id: assignedId })
  for (const ns of [nsLow, nsHigh, nsGone]) await Nameserver.destroy({ id: ns.id })
  await Zone.destroy({ id: subZone.id })
  await Group.destroy({ id: subGroup.id })
  await server.stop()
})

describe('zone routes', () => {
  let auth = { headers: {} }

  it('POST /session establishes a session', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/session',
      payload: {
        username: `${userCase.username}@${groupCase.name}`,
        password: userCase.password,
      },
    })
    assert.ok(res.result.user.id)
    auth.headers = { Authorization: `Bearer ${res.result.session.token}` }
  })

  it(`GET /zone/${nsCase.id}`, async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone/${nsCase.id}`,
      headers: auth.headers,
    })
    // console.log(res.result)
    assert.equal(res.statusCode, 200)
    assert.equal(res.result.zone[0].zone, nsCase.zone)
  })

  it(`GET /zone/${nsCase.id}/ns`, async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone/${nsCase.id}/ns`,
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
    assert.ok(Array.isArray(res.result.ns))
  })

  it('GET /zone?id= returns only that zone', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone?id=${nsCase.id}`,
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(
      res.result.zone.map((z) => z.id),
      [nsCase.id],
    )
    assert.equal(res.result.meta.pagination.filtered, 1)
  })

  it('GET /zone?zone= returns only that zone, in any case', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone?zone=${nsCase.zone.toUpperCase()}`,
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(
      res.result.zone.map((z) => z.id),
      [nsCase.id],
    )
    assert.equal(res.result.meta.pagination.filtered, 1)
  })

  it('GET /zone?search=... returns DB matches', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/zone?search=route.example',
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
    assert.ok(res.result.zone.some((z) => z.zone === nsCase.zone))
  })

  it('POST /zone allocates an id', async () => {
    const testCase = JSON.parse(JSON.stringify(nsCase))
    delete testCase.id
    testCase.gid = groupCase.id
    testCase.zone = 'route2.example.com.'

    const res = await server.inject({
      method: 'POST',
      url: '/zone',
      headers: auth.headers,
      payload: testCase,
    })
    // console.log(res.result)
    assert.equal(res.statusCode, 201)
    assert.equal(res.result.zone.length, 1)
    assert.equal(res.result.zone[0].zone, 'route2.example.com')
    assert.ok(res.result.zone[0].gid)
    case2Id = res.result.zone[0].id
    assert.ok(Number.isInteger(case2Id))
  })

  it('POST /zone rejects a live name in another case', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/zone',
      headers: auth.headers,
      payload: { ...nsCase, id: undefined, zone: `${nsCase.zone.toUpperCase()}.` },
    })
    assert.equal(res.statusCode, 409)
  })

  it('PUT /zone/{id} keeps using the route id', async () => {
    const res = await server.inject({
      method: 'PUT',
      url: `/zone/${case2Id}`,
      headers: auth.headers,
      payload: { description: 'updated' },
    })
    assert.equal(res.statusCode, 200)
    assert.equal(res.result.zone[0].description, 'updated')
  })

  it('GET /zone/{id}', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone/${case2Id}`,
      headers: auth.headers,
    })
    // console.log(res.result)
    assert.equal(res.statusCode, 200)
    assert.ok(res.result.zone[0].gid)
  })

  it('DELETE /zone/{id}', async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/zone/${case2Id}`,
      headers: auth.headers,
    })
    // console.log(res.result)
    assert.equal(res.statusCode, 200)
  })

  it('DELETE /zone/{id} returns 404 when already deleted', async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/zone/${case2Id}`,
      headers: auth.headers,
    })
    // console.log(res.result)
    assert.equal(res.statusCode, 404)
  })

  it('GET /zone/{id} hides a soft-deleted zone', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone/${case2Id}`,
      headers: auth.headers,
    })
    // console.log(res.result)
    // assert.equal(res.statusCode, 200)
    assert.deepEqual(res.result.zone, [])
  })

  it('GET /zone/{id}?deleted=true returns a soft-deleted zone', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone/${case2Id}?deleted=true`,
      headers: auth.headers,
    })
    // console.log(res.result)
    assert.equal(res.statusCode, 200)
    assert.ok(res.result.zone)
  })

  it('GET /zone?gid= excludes subgroup zones by default', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone?gid=${groupCase.id}`,
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
    const zones = res.result.zone.map((z) => z.zone)
    assert.ok(zones.includes(nsCase.zone))
    assert.ok(!zones.includes(subZone.zone))
  })

  it('GET /zone?gid=&include_subgroups=true spans the branch', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone?gid=${groupCase.id}&include_subgroups=true`,
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
    const zones = res.result.zone.map((z) => z.zone)
    assert.ok(zones.includes(nsCase.zone), 'parent zone present')
    assert.ok(zones.includes(subZone.zone), 'subgroup zone present')
  })

  describe('nameservers', () => {
    const post = (payload) => server.inject({ method: 'POST', url: '/zone', headers: auth.headers, payload })
    const put = (id, payload) =>
      server.inject({ method: 'PUT', url: `/zone/${id}`, headers: auth.headers, payload })

    it('POST /zone defaults to the group usable nameservers that are live', async () => {
      assert.ok(await Group.put({ id: subGroup.id, usable_ns: [nsHigh.id, nsGone.id, nsLow.id] }))
      const res = await post(assignedZone)
      assert.equal(res.statusCode, 201)
      assert.deepEqual(res.result.zone[0].nameservers, [nsLow.id, nsHigh.id])
      assignedId = res.result.zone[0].id
    })

    it(`GET /zone/{id}/ns lists the apex NS set, SOA primary first`, async () => {
      const res = await server.inject({ method: 'GET', url: `/zone/${assignedId}/ns`, headers: auth.headers })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.result.ns, [
        { owner: assignedZone.zone, ttl: nsLow.ttl, dname: nsLow.name },
        { owner: assignedZone.zone, ttl: nsHigh.ttl, dname: nsHigh.name },
      ])
    })

    it('PUT /zone/{id} replaces the assignments', async () => {
      const res = await server.inject({
        method: 'PUT',
        url: `/zone/${assignedId}`,
        headers: auth.headers,
        payload: { nameservers: [nsHigh.id] },
      })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.result.zone[0].nameservers, [nsHigh.id])
    })

    it('POST /zone keeps an explicit empty set', async () => {
      await Zone.destroy({ id: assignedId })
      const res = await post({ ...assignedZone, nameservers: [] })
      assert.equal(res.statusCode, 201)
      assert.deepEqual(res.result.zone[0].nameservers, [])
      assignedId = res.result.zone[0].id
      await Group.put({ id: subGroup.id, usable_ns: [] })
    })

    it('POST /zone refuses a deleted or missing nameserver', async () => {
      const zone = 'gone.route.example.com'
      const res = await post({ ...assignedZone, zone, nameservers: [nsLow.id, nsGone.id, 4084] })
      assert.equal(res.statusCode, 400)
      assert.equal(res.result.message, `nameservers 4084, ${nsGone.id} are deleted or do not exist`)
      assert.deepEqual(await Zone.get({ zone }), [])
    })

    it('PUT /zone/{id} refuses a deleted nameserver', async () => {
      const res = await put(assignedId, { nameservers: [nsLow.id, nsGone.id] })
      assert.equal(res.statusCode, 400)
      assert.deepEqual((await Zone.get({ id: assignedId }))[0].nameservers, [])
    })

    it('PUT /zone/{id} restores a zone only onto live nameservers', async () => {
      assert.equal((await put(assignedId, { nameservers: [nsHigh.id] })).statusCode, 200)
      assert.ok(await Zone.delete({ id: assignedId }))
      assert.ok(await Nameserver.delete({ id: nsHigh.id }))

      const refused = await put(assignedId, { deleted: false })
      assert.equal(refused.statusCode, 400)
      assert.equal(refused.result.message, `nameserver ${nsHigh.id} is deleted or does not exist`)
      assert.deepEqual(await Zone.get({ id: assignedId }), [])

      const res = await put(assignedId, { deleted: false, nameservers: [nsLow.id] })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.result.zone[0].nameservers, [nsLow.id])
    })
  })

  it('DELETE /session', async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: '/session',
      headers: auth.headers,
    })
    assert.equal(res.statusCode, 200)
  })
})
