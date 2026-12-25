import assert from 'node:assert/strict'
import { describe, it, before, after } from 'node:test'

import { init } from './index.js'
import Group from '../lib/group/index.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import ZoneRecord from '../lib/zone_record/index.js'

import groupCase from './test/group.json' with { type: 'json' }
import userCase from './test/user.json' with { type: 'json' }
import zoneCase from './test/zone.json' with { type: 'json' }

let server
const createdZoneRecordIds = []

const testGroupId = 5094
const testGroupName = 'route-zr.example.com'
const testZoneId = 5095
const testZoneRecordId = 5096
const bystanderId = 5097

const testZone = {
  ...zoneCase,
  id: testZoneId,
  gid: testGroupId,
  zone: 'route-zr-delete.example.com',
}

const testZoneRecord = {
  id: testZoneRecordId,
  zid: testZoneId,
  owner: 'www.route-zr-delete.example.com.',
  ttl: 300,
  type: 'A',
  address: '203.0.113.6',
}

before(async () => {
  await ZoneRecord.destroy({ id: testZoneRecordId })
  await ZoneRecord.destroy({ id: bystanderId })
  await Zone.destroy({ id: testZoneId })

  const testGroup = { ...groupCase, id: testGroupId, name: testGroupName }
  const testUser = {
    ...userCase,
    id: testGroupId,
    gid: testGroupId,
    email: 'route-zr-delete@example.com',
    username: `route-zr-delete-${testGroupId}`,
  }

  await User.destroy({ id: testGroupId })
  await Group.destroy({ id: testGroupId })
  await Group.create(testGroup)
  await User.create(testUser)
  await Zone.create(testZone)
  await ZoneRecord.create(testZoneRecord)
  await ZoneRecord.create({
    ...testZoneRecord,
    id: bystanderId,
    owner: 'bystander.route-zr-delete.example.com.',
    address: '203.0.113.9',
  })

  server = await init()
})

after(async () => {
  for (const id of createdZoneRecordIds) {
    await ZoneRecord.destroy({ id })
  }
  await ZoneRecord.destroy({ id: testZoneRecordId })
  await ZoneRecord.destroy({ id: bystanderId })
  await Zone.destroy({ id: testZoneId })
  await User.destroy({ id: testGroupId })
  await Group.destroy({ id: testGroupId })
  // a failed before() leaves no server, and an open db connection keeps node running
  if (server) await server.stop()
  else await ZoneRecord.disconnect()
})

describe('zone_record routes', () => {
  let auth = { headers: {} }

  it('POST /session establishes a session', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/session',
      payload: {
        username: `route-zr-delete-${testGroupId}@${testGroupName}`,
        password: userCase.password,
      },
    })

    assert.equal(res.statusCode, 200)
    assert.ok(res.result.session.token)
    auth.headers = { Authorization: `Bearer ${res.result.session.token}` }
  })

  it('POST /zone_record creates and returns array payload', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/zone_record',
      headers: auth.headers,
      payload: {
        zid: testZoneId,
        owner: 'new.route-zr-delete.example.com.',
        ttl: 300,
        type: 'A',
        address: '203.0.113.7',
      },
    })

    assert.equal(res.statusCode, 201)
    assert.ok(Array.isArray(res.result.zone_record))
    assert.equal(res.result.zone_record.length, 1)
    assert.equal(res.result.zone_record[0].type, 'A')
    assert.equal(res.result.zone_record[0].owner, 'new.route-zr-delete.example.com.')

    createdZoneRecordIds.push(res.result.zone_record[0].id)
  })

  it('PUT /zone_record/{id} keeps using the route id', async () => {
    const id = createdZoneRecordIds[0]
    const res = await server.inject({
      method: 'PUT',
      url: `/zone_record/${id}`,
      headers: auth.headers,
      payload: { description: 'updated' },
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.result.zone_record[0].description, 'updated')
  })

  it('PUT /zone_record/{id} restores a deleted record', async () => {
    const id = createdZoneRecordIds[0]
    const send = (method, payload) =>
      server.inject({ method, url: `/zone_record/${id}`, headers: auth.headers, payload })
    assert.equal((await send('DELETE')).statusCode, 200)

    const res = await send('PUT', { deleted: false })
    assert.equal(res.statusCode, 200)
    assert.equal(res.result.zone_record[0].id, id)
    assert.equal(res.result.zone_record[0].description, 'updated')
  })

  it('POST /zone_record accepts omitted ttl and stores 0', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/zone_record',
      headers: auth.headers,
      payload: {
        zid: testZoneId,
        owner: 'default-ttl.route-zr-delete.example.com.',
        type: 'A',
        address: '203.0.113.8',
      },
    })

    assert.equal(res.statusCode, 201)
    assert.ok(Array.isArray(res.result.zone_record))
    assert.equal(res.result.zone_record.length, 1)
    assert.equal(res.result.zone_record[0].ttl, 0)
    assert.equal(res.result.zone_record[0].owner, 'default-ttl.route-zr-delete.example.com.')

    createdZoneRecordIds.push(res.result.zone_record[0].id)
  })

  it('POST /zone_record refuses a record already stored, in any case', async () => {
    const twin = { ...testZoneRecord, owner: testZoneRecord.owner.toUpperCase() }
    delete twin.id
    const res = await server.inject({
      method: 'POST',
      url: '/zone_record',
      headers: auth.headers,
      payload: twin,
    })

    assert.equal(res.statusCode, 409)
    assert.match(res.result.message, new RegExp(`zone record ${testZoneRecordId}`))
  })

  it('GET /zone_record paginates and returns meta.pagination', async () => {
    const token = 'pgtest'
    for (let i = 0; i < 3; i++) {
      const res = await server.inject({
        method: 'POST',
        url: '/zone_record',
        headers: auth.headers,
        payload: {
          zid: testZoneId,
          owner: `${token}${i}.route-zr-delete.example.com.`,
          ttl: 300,
          type: 'A',
          address: `203.0.113.${20 + i}`,
        },
      })
      createdZoneRecordIds.push(res.result.zone_record[0].id)
    }

    const res = await server.inject({
      method: 'GET',
      url: `/zone_record?zid=${testZoneId}&search=${token}&limit=2&sort_by=owner&sort_dir=asc`,
      headers: auth.headers,
    })

    assert.equal(res.statusCode, 200)
    if (res.result.zone_record.length !== 2) {
      const all = await ZoneRecord.get({ zid: testZoneId })
      console.error('DIAGZR createdIds=', JSON.stringify(createdZoneRecordIds))
      console.error('DIAGZR limit-query result=', JSON.stringify(res.result.zone_record))
      console.error('DIAGZR filtered=', res.result.meta.pagination.filtered)
      console.error(
        'DIAGZR all-records-for-zid=',
        JSON.stringify(all.map((r) => ({ id: r.id, zid: r.zid, owner: r.owner, deleted: r.deleted }))),
      )
    }
    assert.equal(res.result.zone_record.length, 2)
    assert.equal(res.result.zone_record[0].owner, `${token}0.route-zr-delete.example.com.`)
    assert.equal(res.result.meta.pagination.filtered, 3)
    assert.equal(res.result.meta.pagination.limit, 2)
    assert.equal(res.result.meta.pagination.offset, 0)
    assert.ok(res.result.meta.pagination.total >= 3)
  })

  it("GET /zone_record leaves out a deleted zone's records unless asked by zone", async () => {
    const list = async (url) => (await server.inject({ method: 'GET', url, headers: auth.headers })).result
    const ids = (result) => result.zone_record.map((r) => r.id)
    assert.ok(ids(await list('/zone_record')).includes(testZoneRecordId))

    await Zone.delete({ id: testZoneId })
    try {
      const groupWide = await list('/zone_record')
      assert.deepEqual(ids(groupWide), [])
      assert.equal(groupWide.meta.pagination.total, 0)
      assert.ok(ids(await list(`/zone_record?zid=${testZoneId}`)).includes(testZoneRecordId))
    } finally {
      await Zone.delete({ id: testZoneId, deleted: 0 })
    }
  })

  it(`PUT /zone_record/${testZoneRecordId} updates the record in the path`, async () => {
    const res = await server.inject({
      method: 'PUT',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
      payload: { address: '198.51.100.99' },
    })

    assert.equal(res.statusCode, 200)
    assert.equal((await ZoneRecord.get({ id: testZoneRecordId }))[0].address, '198.51.100.99')
  })

  it(`PUT /zone_record/${testZoneRecordId} refuses a type change it can't complete`, async () => {
    const res = await server.inject({
      method: 'PUT',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
      payload: { type: 'MX' },
    })

    assert.equal(res.statusCode, 400)
    assert.match(res.result.message, /preference is required/)
    assert.equal((await ZoneRecord.get({ id: testZoneRecordId }))[0].type, 'A')
  })

  it(`PUT /zone_record/${testZoneRecordId} refuses an address the type can't hold`, async () => {
    const res = await server.inject({
      method: 'PUT',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
      payload: { address: '1.2.3' },
    })

    assert.equal(res.statusCode, 400)
    assert.equal((await ZoneRecord.get({ id: testZoneRecordId }))[0].address, '198.51.100.99')
  })

  it(`PUT /zone_record/${testZoneRecordId} takes the record as the web UI sends it`, async () => {
    const [stored] = await ZoneRecord.get({ id: testZoneRecordId })
    const { zid, owner, type, address } = stored
    const res = await server.inject({
      method: 'PUT',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
      payload: { zid, owner, type, ttl: stored.ttl + 1, address },
    })

    assert.equal(res.statusCode, 200)
    assert.equal((await ZoneRecord.get({ id: testZoneRecordId }))[0].ttl, stored.ttl + 1)
  })

  it(`PUT /zone_record/${testZoneRecordId} refuses a TXT with no data`, async () => {
    const res = await server.inject({
      method: 'PUT',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
      payload: { type: 'TXT' },
    })
    assert.equal(res.statusCode, 400)

    const list = await server.inject({
      method: 'GET',
      url: `/zone_record?zid=${testZoneId}`,
      headers: auth.headers,
    })
    assert.equal(list.statusCode, 200)
  })

  // asserts on the bystander alone, so a schema that refuses a payload id
  // leaves this passing rather than pinning the status code
  it(`PUT /zone_record/${testZoneRecordId} leaves ${bystanderId} alone`, async () => {
    await server.inject({
      method: 'PUT',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
      payload: { id: bystanderId, address: '198.51.100.50' },
    })

    assert.equal((await ZoneRecord.get({ id: bystanderId }))[0].address, '203.0.113.9')
  })

  it(`DELETE /zone_record/${testZoneRecordId} soft-deletes record`, async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
    })

    assert.equal(res.statusCode, 200)
    assert.ok(Array.isArray(res.result.zone_record))
    assert.equal(res.result.zone_record[0].id, testZoneRecordId)
    assert.equal(res.result.zone_record[0].deleted, true)
  })

  it(`GET /zone_record/${testZoneRecordId} hides deleted by default`, async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
    })

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.result.zone_record, [])
  })

  it(`GET /zone_record/${testZoneRecordId}?deleted=true returns soft-deleted record`, async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/zone_record/${testZoneRecordId}?deleted=true`,
      headers: auth.headers,
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.result.zone_record[0].id, testZoneRecordId)
    assert.equal(res.result.zone_record[0].deleted, true)
  })

  it(`DELETE /zone_record/${testZoneRecordId} returns 404 when already deleted`, async () => {
    const res = await server.inject({
      method: 'DELETE',
      url: `/zone_record/${testZoneRecordId}`,
      headers: auth.headers,
    })

    assert.equal(res.statusCode, 404)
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
