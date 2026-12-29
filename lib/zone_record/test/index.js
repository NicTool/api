import fs from 'node:fs'
import path from 'node:path'

import assert from 'node:assert/strict'
import { describe, it, after, before } from 'node:test'

import ZoneRecord from '../index.js'
import Zone from '../../zone/index.js'

import zoneCase from '../../zone/test/zone.json' with { type: 'json' }

after(async () => {
  // await ZoneRecord.destroy({ id: testCase.id })
  await ZoneRecord.disconnect()
})

describe('zone_record', function () {
  it('CREATE accepts omitted ttl and stores 0', async () => {
    const testCase = {
      id: 60001,
      zid: 4096, // the fixture zone, as the rrs/*.json cases use
      owner: 'missing-ttl.example.com.',
      type: 'A',
      address: '203.0.113.45',
    }

    await ZoneRecord.destroy({ id: testCase.id })

    try {
      await ZoneRecord.create(testCase)
      const zrs = await ZoneRecord.get({ id: testCase.id })
      assert.equal(zrs[0].ttl, 0)
      assert.equal(zrs[0].owner, testCase.owner)
      assert.equal(zrs[0].type, testCase.type)
    } finally {
      await ZoneRecord.destroy({ id: testCase.id })
    }
  })

  it('CREATE refuses a record the type cannot hold', async () => {
    const base = { id: 60002, zid: 4096, owner: 'invalid.example.com.', ttl: 300 }
    await ZoneRecord.destroy({ id: base.id })
    for (const record of [
      { ...base, type: 'A', address: '1.2.3' },
      { ...base, type: 'MX' },
      { ...base, owner: 'invalid', type: 'A', address: '203.0.113.45' },
    ]) {
      await assert.rejects(ZoneRecord.create(record), { code: 'STORE_INVALID' })
    }
    assert.deepEqual(await ZoneRecord.get({ id: base.id }), [])
  })

  for (const rrType of fs.readdirSync('lib/zone_record/test/rrs')) {
    // if (rrType !== 'tlsa.json') continue
    describe(`${path.basename(rrType, '.json').toUpperCase()}`, function () {
      let testCase

      before(async () => {
        testCase = JSON.parse(fs.readFileSync(`lib/zone_record/test/rrs/${rrType}`))
        await ZoneRecord.destroy({ id: testCase.id })
        await ZoneRecord.create(testCase)
      })

      after(async () => {
        await ZoneRecord.destroy({ id: testCase.id })
      })

      it('GET by id', async () => {
        const zrs = await ZoneRecord.get({ id: testCase.id })
        delete zrs[0].last_modified
        assert.deepEqual(zrs[0], testCase)
      })

      it('GET by name', async () => {
        const zrs = await ZoneRecord.get({
          owner: testCase.owner,
          type: testCase.type,
          zid: testCase.zid,
        })
        delete zrs[0].last_modified
        assert.deepEqual(zrs[0], testCase)
      })

      it('PUT makes changes', async () => {
        assert.ok(await ZoneRecord.put({ id: testCase.id, ttl: 3600 }))
        const zrs = await ZoneRecord.get({ id: testCase.id })
        delete zrs[0].last_modified
        assert.deepEqual(zrs[0], { ...testCase, ttl: 3600 })
        assert.ok(await ZoneRecord.put({ id: testCase.id, ttl: testCase.ttl }))
      })

      it('PUT accepts the whole record in RFC fields', async () => {
        assert.ok(await ZoneRecord.put({ ...testCase, ttl: testCase.ttl + 1 }))
        const zrs = await ZoneRecord.get({ id: testCase.id })
        delete zrs[0].last_modified
        assert.deepEqual(zrs[0], { ...testCase, ttl: testCase.ttl + 1 })
        assert.ok(await ZoneRecord.put({ id: testCase.id, ttl: testCase.ttl }))
      })

      it('PUT answers false when nothing changes', async () => {
        assert.equal(await ZoneRecord.put({ id: testCase.id, ttl: testCase.ttl }), false)
        assert.equal(await ZoneRecord.put({ ...testCase }), false)
      })

      describe('DELETE', async () => {
        it('deletes a zr', async () => {
          assert.ok(await ZoneRecord.delete({ id: testCase.id }))
        })
        it('deleted zr is not found', async () => {
          let zrs = await ZoneRecord.get({ id: testCase.id })
          assert.equal(zrs.length, 0)
        })
        it('deleted zr can be retrieved', async () => {
          let zrs = await ZoneRecord.get({ id: testCase.id, deleted: true })
          assert.equal(zrs[0]?.deleted, true)
        })
        it('deleted record can be restored', async () => {
          await ZoneRecord.delete({ id: testCase.id, deleted: false }) // restore
          let zrs = await ZoneRecord.get({ id: testCase.id })
          assert.equal(zrs[0].deleted, undefined)
        })
      })
    })
  }

  describe('PUT of part of the rdata', function () {
    const naptr = JSON.parse(fs.readFileSync('lib/zone_record/test/rrs/naptr.json'))
    const base = { id: 60301, zid: 4096, owner: 'retype.example.com.', ttl: 300 }

    before(async () => {
      await ZoneRecord.destroy({ id: naptr.id })
      await ZoneRecord.create(naptr)
    })

    after(async () => {
      await ZoneRecord.destroy({ id: naptr.id })
      await ZoneRecord.destroy({ id: base.id })
    })

    it('keeps the NAPTR fields that share a column', async () => {
      assert.ok(await ZoneRecord.put({ id: naptr.id, regexp: '!^.*$!sip:info@example.com!' }))
      const [zr] = await ZoneRecord.get({ id: naptr.id })
      delete zr.last_modified
      assert.deepEqual(zr, { ...naptr, regexp: '!^.*$!sip:info@example.com!' })
    })

    it('drops the old rdata when the type changes', async () => {
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create({ ...base, type: 'A', address: '203.0.113.7' })
      assert.ok(
        await ZoneRecord.put({ id: base.id, type: 'MX', preference: 10, exchange: 'mail.example.com.' }),
      )
      const [zr] = await ZoneRecord.get({ id: base.id })
      delete zr.last_modified
      assert.deepEqual(zr, { ...base, type: 'MX', preference: 10, exchange: 'mail.example.com.' })
    })

    it('drops the old rdata when the whole record comes back with a new type', async () => {
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create({
        ...base,
        type: 'SRV',
        priority: 5,
        weight: 10,
        port: 5060,
        target: 'sip.example.com.',
      })
      const [stored] = await ZoneRecord.get({ id: base.id })
      assert.ok(await ZoneRecord.put({ ...stored, type: 'A', address: '203.0.113.9' }))
      const [zr] = await ZoneRecord.get({ id: base.id })
      delete zr.last_modified
      assert.deepEqual(zr, { ...base, type: 'A', address: '203.0.113.9' })
    })

    it('refuses a type change that leaves the new type incomplete', async () => {
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create({ ...base, type: 'A', address: '203.0.113.7' })
      await assert.rejects(ZoneRecord.put({ id: base.id, type: 'MX' }), /preference is required/)
      const [zr] = await ZoneRecord.get({ id: base.id })
      assert.equal(zr.type, 'A')
      assert.equal(zr.address, '203.0.113.7')
    })

    it('refuses rdata that the record type cannot hold', async () => {
      const soa = { ...JSON.parse(fs.readFileSync('lib/zone_record/test/rrs/soa.json')), id: base.id }
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create(soa)
      await assert.rejects(ZoneRecord.put({ id: base.id, serial: 'abc' }), { code: 'STORE_INVALID' })
      await assert.rejects(ZoneRecord.put({ id: base.id, serial: [soa.serial] }), { code: 'STORE_INVALID' })
      assert.equal((await ZoneRecord.get({ id: base.id }))[0].serial, soa.serial)
    })

    it('takes a whole SOA sent back with only a new ttl', async () => {
      const [stored] = await ZoneRecord.get({ id: base.id })
      assert.ok(await ZoneRecord.put({ ...stored, ttl: stored.ttl + 1 }))
      assert.equal((await ZoneRecord.get({ id: base.id }))[0].ttl, stored.ttl + 1)
    })

    it('refuses an address the type cannot hold', async () => {
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create({ ...base, type: 'A', address: '203.0.113.7' })
      await assert.rejects(ZoneRecord.put({ id: base.id, address: '1.2.3' }), { code: 'STORE_INVALID' })
      assert.equal((await ZoneRecord.get({ id: base.id }))[0].address, '203.0.113.7')
    })

    it('takes the whole record sent back with only a new ttl', async () => {
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create({ ...base, type: 'A', address: '203.0.113.7' })
      const [stored] = await ZoneRecord.get({ id: base.id })
      assert.ok(await ZoneRecord.put({ ...stored, ttl: 600 }))
      assert.equal((await ZoneRecord.get({ id: base.id }))[0].ttl, 600)
    })

    it('reads back an SRV with priority 0 and refuses an IP as its target', async () => {
      const srv = { ...base, type: 'SRV', priority: 0, weight: 0, port: 5060, target: 'sip.example.com.' }
      await ZoneRecord.destroy({ id: base.id })
      await ZoneRecord.create(srv)
      const [stored] = await ZoneRecord.get({ id: base.id })
      assert.equal(stored.priority, 0)
      assert.equal(stored.weight, 0)
      await assert.rejects(ZoneRecord.put({ id: base.id, target: '1.2.3.4' }), { code: 'STORE_INVALID' })
      assert.equal((await ZoneRecord.get({ id: base.id }))[0].target, 'sip.example.com.')
    })

    it('takes a NAPTR with an empty regexp', async () => {
      const [before] = await ZoneRecord.get({ id: naptr.id })
      const { regexp, ...rest } = before
      await ZoneRecord.destroy({ id: naptr.id })
      assert.ok(regexp !== undefined)
      await ZoneRecord.create({ ...rest, id: naptr.id })
      assert.equal((await ZoneRecord.get({ id: naptr.id }))[0].regexp ?? '', '')
      await ZoneRecord.destroy({ id: naptr.id })
      await ZoneRecord.create(naptr)
    })

    it('refuses a NAPTR field holding the column delimiter', async () => {
      const [before] = await ZoneRecord.get({ id: naptr.id })
      await assert.rejects(ZoneRecord.put({ id: naptr.id, service: "SIP+D2U','x" }), {
        code: 'STORE_INVALID',
      })
      await assert.rejects(ZoneRecord.put({ id: naptr.id, service: "foo'," }), { code: 'STORE_INVALID' })
      assert.equal((await ZoneRecord.get({ id: naptr.id }))[0].regexp, before.regexp)
    })

    it('drops a NAPTR replacement when the type changes', async () => {
      assert.ok(await ZoneRecord.put({ id: naptr.id, type: 'A', address: '203.0.113.8' }))
      const [zr] = await ZoneRecord.get({ id: naptr.id })
      delete zr.last_modified
      assert.deepEqual(zr, {
        id: naptr.id,
        zid: naptr.zid,
        owner: naptr.owner,
        ttl: naptr.ttl,
        type: 'A',
        address: '203.0.113.8',
      })
    })
  })

  describe('a type change leaves only the new rdata', function () {
    const id = 60302
    after(async () => {
      await ZoneRecord.destroy({ id })
    })

    for (const rrType of fs.readdirSync('lib/zone_record/test/rrs')) {
      it(`${path.basename(rrType, '.json').toUpperCase()} to A`, async () => {
        const testCase = { ...JSON.parse(fs.readFileSync(`lib/zone_record/test/rrs/${rrType}`)), id }
        await ZoneRecord.destroy({ id })
        await ZoneRecord.create(testCase)
        assert.ok(await ZoneRecord.put({ id, type: 'A', address: '203.0.113.9' }))
        const [zr] = await ZoneRecord.get({ id })
        delete zr.last_modified
        const { zid, owner, ttl } = testCase
        assert.deepEqual(zr, { id, zid, owner, ttl, type: 'A', address: '203.0.113.9' })
      })
    }
  })

  describe('pagination, search & sort', function () {
    // Tests run against a shared DB; a unique owner token isolates these
    // assertions from any other records that already exist in the zone.
    //
    // The zone has to be one the fixtures create
    const pZid = 4096 // the fixture zone, as the rrs/*.json cases use
    const token = 'zrpgtok'
    const letters = ['ccc', 'aaa', 'eee', 'bbb', 'ddd'] // created out of sorted order
    const idBase = 60210
    const label = (r) => r.owner.split('.')[0].replace(`${token}-`, '')

    before(async () => {
      for (let i = 0; i < letters.length; i++) {
        await ZoneRecord.destroy({ id: idBase + i })
        await ZoneRecord.create({
          id: idBase + i,
          zid: pZid,
          owner: `${token}-${letters[i]}.example.com.`,
          type: 'A',
          address: `203.0.113.${10 + i}`,
          ttl: 300,
        })
      }
    })

    after(async () => {
      for (let i = 0; i < letters.length; i++) await ZoneRecord.destroy({ id: idBase + i })
    })

    it('sorts by owner ascending and descending', async () => {
      const asc = await ZoneRecord.get({ zid: pZid, search: token, sort_by: 'owner', sort_dir: 'asc' })
      assert.deepEqual(asc.map(label), ['aaa', 'bbb', 'ccc', 'ddd', 'eee'])
      const desc = await ZoneRecord.get({ zid: pZid, search: token, sort_by: 'owner', sort_dir: 'desc' })
      assert.deepEqual(desc.map(label), ['eee', 'ddd', 'ccc', 'bbb', 'aaa'])
    })

    it('paginates with limit/offset over a stable sort', async () => {
      const page1 = await ZoneRecord.get({ zid: pZid, search: token, sort_by: 'owner', limit: 2, offset: 0 })
      const page2 = await ZoneRecord.get({ zid: pZid, search: token, sort_by: 'owner', limit: 2, offset: 2 })
      assert.deepEqual(page1.map(label), ['aaa', 'bbb'])
      assert.deepEqual(page2.map(label), ['ccc', 'ddd'])
    })

    it('filters by search on owner', async () => {
      const zrs = await ZoneRecord.get({ zid: pZid, search: `${token}-bbb` })
      assert.equal(zrs.length, 1)
      assert.match(zrs[0].owner, new RegExp(`^${token}-bbb\\.`))
    })

    it('count reflects the search filter', async () => {
      assert.equal(await ZoneRecord.count({ zid: pZid, search: token }), 5)
      assert.equal(await ZoneRecord.count({ zid: pZid, search: `${token}-bbb` }), 1)
    })

    it('searches without regard to case', async () => {
      assert.equal(await ZoneRecord.count({ zid: pZid, search: token.toUpperCase() }), 5)
      const zrs = await ZoneRecord.get({ zid: pZid, search: `${token}-BBB` })
      assert.equal(zrs.length, 1)
    })
  })

  describe('name case', function () {
    const ids = [60401, 60402, 60403, 60404]
    const base = { zid: 4096, ttl: 300 }

    before(async () => {
      for (const id of ids) await ZoneRecord.destroy({ id })
    })

    after(async () => {
      for (const id of ids) await ZoneRecord.destroy({ id })
    })

    it('stores the owner and name rdata in lowercase', async () => {
      await ZoneRecord.create({
        ...base,
        id: ids[0],
        owner: 'Case-Alias.Example.COM.',
        type: 'CNAME',
        cname: 'Case-Target.Example.COM.',
      })
      const [zr] = await ZoneRecord.get({ id: ids[0] })
      assert.equal(zr.owner, 'case-alias.example.com.')
      assert.equal(zr.cname, 'case-target.example.com.')
    })

    it('lowercases a name a PUT changes', async () => {
      assert.ok(await ZoneRecord.put({ id: ids[0], cname: 'Other-Target.Example.COM.' }))
      const [zr] = await ZoneRecord.get({ id: ids[0] })
      assert.equal(zr.cname, 'other-target.example.com.')
    })

    it('keeps the case of rdata that is not a name', async () => {
      await ZoneRecord.create({
        ...base,
        id: ids[1],
        owner: 'Case-Txt.example.com.',
        type: 'TXT',
        data: 'Mixed Case',
      })
      const [zr] = await ZoneRecord.get({ id: ids[1] })
      assert.equal(zr.owner, 'case-txt.example.com.')
      assert.equal(zr.data, 'Mixed Case')
    })
  })

  describe('duplicates', function () {
    const ids = [60405, 60406, 60407, 60408]
    const a = {
      id: ids[0],
      zid: 4096,
      owner: 'dup.example.com.',
      ttl: 300,
      type: 'A',
      address: '203.0.113.50',
    }
    const aaaa = { ...a, id: ids[1], type: 'AAAA', address: '2001:db8::50' }

    before(async () => {
      for (const id of ids) await ZoneRecord.destroy({ id })
      await ZoneRecord.create(a)
      await ZoneRecord.create(aaaa)
    })

    after(async () => {
      for (const id of ids) await ZoneRecord.destroy({ id })
    })

    it('refuses a record that differs from one stored only in name case and TTL', async () => {
      const twin = { ...a, id: ids[2], owner: 'DUP.Example.com.', ttl: 60 }
      await assert.rejects(ZoneRecord.create(twin), { code: 'STORE_CONFLICT', message: /zone record 60405/ })
      assert.equal((await ZoneRecord.get({ id: ids[2] })).length, 0)
    })

    it('refuses rdata written another way', async () => {
      const twin = { ...aaaa, id: ids[2], address: '2001:DB8:0:0:0:0:0:50' }
      await assert.rejects(ZoneRecord.create(twin), { code: 'STORE_CONFLICT' })
    })

    it('takes the same name and type with other rdata', async () => {
      await ZoneRecord.create({ ...a, id: ids[2], address: '203.0.113.51' })
      assert.equal((await ZoneRecord.get({ id: ids[2] })).length, 1)
    })

    it('takes a deleted twin', async () => {
      await ZoneRecord.create({ ...a, id: ids[3], deleted: true })
      assert.equal((await ZoneRecord.get({ id: ids[3], deleted: true })).length, 1)
      await ZoneRecord.destroy({ id: ids[3] })
    })

    it('refuses a PUT that makes one record the twin of another', async () => {
      await assert.rejects(ZoneRecord.put({ id: ids[2], address: a.address }), { code: 'STORE_CONFLICT' })
      assert.equal((await ZoneRecord.get({ id: ids[2] }))[0].address, '203.0.113.51')
    })

    it('takes a PUT that leaves name, type and rdata as they were', async () => {
      assert.ok(await ZoneRecord.put({ id: a.id, ttl: 600 }))
      assert.ok(await ZoneRecord.put({ ...a }))
    })
  })
})

describe('a record and its place in the zone', () => {
  const ids = [60420, 60421, 60422, 60423, 60424]
  const rec = (id, owner, type, fields) => ({ id, zid: 4096, owner, ttl: 300, type, ...fields })
  const destroyAll = async () => {
    for (const id of ids) await ZoneRecord.destroy({ id })
  }

  before(destroyAll)
  after(destroyAll)

  it('refuses an owner outside the zone', async () => {
    await assert.rejects(
      ZoneRecord.create(rec(ids[0], 'www.elsewhere.example.', 'A', { address: '203.0.113.70' })),
      { code: 'STORE_INVALID', message: /outside the zone example.com/ },
    )
  })

  it('refuses an owner outside a deleted zone', async () => {
    const zone = { ...zoneCase, id: 4078, zone: 'gone.example.com', deleted: true }
    await Zone.destroy({ id: zone.id })
    await Zone.create(zone)
    try {
      await assert.rejects(
        ZoneRecord.create(rec(ids[0], 'www.example.com.', 'A', { address: '203.0.113.73', zid: zone.id })),
        { code: 'STORE_INVALID', message: /outside the zone gone.example.com/ },
      )
    } finally {
      await Zone.destroy({ id: zone.id })
    }
  })

  it('refuses a CNAME at the apex', async () => {
    await assert.rejects(
      ZoneRecord.create(rec(ids[0], 'example.com.', 'CNAME', { cname: 'www.example.com.' })),
      {
        code: 'STORE_INVALID',
        message: /apex/,
      },
    )
  })

  it('refuses a CNAME where other records are, whatever the case', async () => {
    await ZoneRecord.create(rec(ids[0], 'shared.example.com.', 'A', { address: '203.0.113.71' }))
    await assert.rejects(
      ZoneRecord.create(rec(ids[1], 'Shared.example.com.', 'CNAME', { cname: 'www.example.com.' })),
      { code: 'STORE_CONFLICT', message: /shared.example.com already has A records/ },
    )
  })

  it('refuses other records, or a second CNAME, at a CNAME', async () => {
    await ZoneRecord.create(rec(ids[1], 'alias.example.com.', 'CNAME', { cname: 'www.example.com.' }))
    await assert.rejects(ZoneRecord.create(rec(ids[2], 'Alias.example.com.', 'TXT', { data: 'x' })), {
      code: 'STORE_CONFLICT',
      message: /alias.example.com is a CNAME/,
    })
    await assert.rejects(
      ZoneRecord.create(rec(ids[2], 'alias.example.com.', 'CNAME', { cname: 'mail.example.com.' })),
      { code: 'STORE_CONFLICT' },
    )
  })

  it('refuses a PUT that renames a record onto a CNAME', async () => {
    await assert.rejects(ZoneRecord.put({ id: ids[0], owner: 'alias.example.com.' }), {
      code: 'STORE_CONFLICT',
    })
    assert.equal((await ZoneRecord.get({ id: ids[0] }))[0].owner, 'shared.example.com.')
  })

  it('takes a CNAME once the other records are deleted, and a PUT to the CNAME itself', async () => {
    await ZoneRecord.delete({ id: ids[0] })
    await ZoneRecord.create(rec(ids[3], 'shared.example.com.', 'CNAME', { cname: 'www.example.com.' }))
    assert.ok(await ZoneRecord.put({ id: ids[3], cname: 'mail.example.com.' }))
  })

  it('takes a deleted record in the way', async () => {
    await ZoneRecord.create(
      rec(ids[4], 'alias.example.com.', 'A', { address: '203.0.113.72', deleted: true }),
    )
    assert.equal((await ZoneRecord.get({ id: ids[4], deleted: true })).length, 1)
  })
})

describe('a record change and its zone serial', () => {
  // the owner sits in both: inside the first zone, at the apex of the second
  const from = { ...zoneCase, id: 4076, zone: 'serial.example.com', serial: 10 }
  const to = { ...zoneCase, id: 4077, zone: 'a.serial.example.com', serial: 20 }
  const record = { id: 60070, zid: from.id, owner: 'a.serial.example.com.', ttl: 300, type: 'A' }
  const serials = async () =>
    Promise.all([from, to].map(async ({ id }) => (await Zone.get({ id }))[0].serial))

  async function destroyAll() {
    await ZoneRecord.destroy({ id: record.id })
    for (const { id } of [from, to]) await Zone.destroy({ id })
  }

  before(async () => {
    await destroyAll()
    for (const zone of [from, to]) await Zone.create(zone)
  })

  after(destroyAll)

  it('goes up on create', async () => {
    await ZoneRecord.create({ ...record, address: '203.0.113.60' })
    assert.deepEqual(await serials(), [11, 20])
  })

  it('goes up on an edit, and stays when nothing changes', async () => {
    assert.ok(await ZoneRecord.put({ id: record.id, ttl: 600 }))
    assert.deepEqual(await serials(), [12, 20])
    assert.equal(await ZoneRecord.put({ id: record.id, ttl: 600 }), false)
    assert.deepEqual(await serials(), [12, 20])
  })

  it('stays when an edit is refused', async () => {
    await assert.rejects(ZoneRecord.put({ id: record.id, address: 'nope' }), { code: 'STORE_INVALID' })
    assert.deepEqual(await serials(), [12, 20])
  })

  it('goes up in both zones when a record moves', async () => {
    assert.ok(await ZoneRecord.put({ id: record.id, zid: to.id }))
    assert.deepEqual(await serials(), [13, 21])
  })

  it('goes up on delete and restore, and stays on a repeated delete', async () => {
    await ZoneRecord.delete({ id: record.id })
    assert.deepEqual(await serials(), [13, 22])
    await ZoneRecord.delete({ id: record.id })
    assert.deepEqual(await serials(), [13, 22])
    await ZoneRecord.delete({ id: record.id, deleted: 0 })
    assert.deepEqual(await serials(), [13, 23])
  })
})

describe('a zone rename and its records', () => {
  const zone = { ...zoneCase, id: 4077, zone: 'rename.example.com' }
  const ids = [60430, 60431]
  const rec = (id, owner, fields = {}) => ({
    id,
    zid: zone.id,
    owner,
    ttl: 300,
    type: 'A',
    address: '203.0.113.80',
    ...fields,
  })
  const ownerOf = async (id, deleted = false) => (await ZoneRecord.get({ id, deleted }))[0].owner
  const reset = async () => {
    for (const id of ids) await ZoneRecord.destroy({ id })
    await Zone.destroy({ id: zone.id })
  }

  before(async () => {
    await reset()
    await Zone.create(zone)
    await ZoneRecord.create(rec(ids[0], 'www.rename.example.com.'))
    await ZoneRecord.create(
      rec(ids[1], 'old.rename.example.com.', { address: '203.0.113.81', deleted: true }),
    )
  })
  after(reset)

  it('moves its records, deleted ones too, to the new name', async () => {
    assert.ok(await Zone.put({ id: zone.id, zone: 'Renamed.example.com.' }))
    assert.equal(await ownerOf(ids[0]), 'www.renamed.example.com.')
    assert.equal(await ownerOf(ids[1], true), 'old.renamed.example.com.')
  })

  it('moves them back', async () => {
    assert.ok(await Zone.put({ id: zone.id, zone: zone.zone }))
    assert.equal(await ownerOf(ids[0]), 'www.rename.example.com.')
  })

  it('moves the records of a deleted zone, so restoring it needs no check', async () => {
    await Zone.delete({ id: zone.id })
    assert.ok(await Zone.put({ id: zone.id, zone: 'renamed.example.com' }))
    assert.equal(await ownerOf(ids[0]), 'www.renamed.example.com.')
    assert.ok(await Zone.put({ id: zone.id, zone: zone.zone, deleted: false }))
    assert.equal(await ownerOf(ids[0]), 'www.rename.example.com.')
  })

  it('leaves records alone when the zone keeps its name', async () => {
    await Zone.put({ id: zone.id, zone: 'RENAME.example.com.' })
    assert.equal(await ownerOf(ids[0]), 'www.rename.example.com.')
  })
})
