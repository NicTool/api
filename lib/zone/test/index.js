import assert from 'node:assert/strict'
import { describe, it, after, before } from 'node:test'

import Zone from '../index.js'
import Nameserver from '../../nameserver/index.js'

import testCase from './zone.json' with { type: 'json' }
import nsCase from '../../nameserver/test/nameserver.json' with { type: 'json' }

const nsA = { ...nsCase, id: 4082, name: 'a.zone-test.example.com.', ttl: 7200 }
const nsB = { ...nsCase, id: 4081, name: 'b.zone-test.example.com.' }
const nsGone = { ...nsCase, id: 4083, name: 'gone.zone-test.example.com.' }

before(async () => {
  await Zone.destroy({ id: testCase.id })
  await Zone.create(testCase)
  for (const ns of [nsA, nsB, nsGone]) {
    await Nameserver.destroy({ id: ns.id })
    await Nameserver.create(ns)
  }
  await Nameserver.delete({ id: nsGone.id })
})

after(async () => {
  // await Zone.destroy({ id: testCase.id })
  for (const ns of [nsA, nsB, nsGone]) await Nameserver.destroy({ id: ns.id })
  await Zone.disconnect()
})

describe('zone', function () {
  it('gets zone by id', async () => {
    const g = await Zone.get({ id: testCase.id })
    delete g[0].last_modified
    assert.deepEqual(g[0], { ...testCase, nameservers: [] })
  })

  describe('nameservers', () => {
    after(async () => {
      await Zone.put({ id: testCase.id, nameservers: [] })
    })

    it('stores assignments in ascending id order', async () => {
      assert.ok(await Zone.put({ id: testCase.id, nameservers: [nsA.id, nsB.id, nsA.id] }))
      const [z] = await Zone.get({ id: testCase.id })
      assert.deepEqual(z.nameservers, [nsB.id, nsA.id])
    })

    it('leaves assignments alone when a put omits them', async () => {
      assert.ok(await Zone.put({ id: testCase.id, description: 'kept ns' }))
      const [z] = await Zone.get({ id: testCase.id })
      assert.deepEqual(z.nameservers, [nsB.id, nsA.id])
      await Zone.put({ id: testCase.id, description: testCase.description })
    })

    it('lists the assigned nameservers, lowest id first', async () => {
      await Zone.put({ id: testCase.id, nameservers: [nsA.id, nsB.id] })
      const zoneName = testCase.zone
      assert.deepEqual(await Zone.nameserversFor(testCase.id), [
        { zone: zoneName, name: nsB.name, ttl: nsB.ttl },
        { zone: zoneName, name: nsA.name, ttl: nsA.ttl },
      ])
    })

    it('skips a deleted nameserver that a 2.x zone still lists', async () => {
      const legacy = { ...nsCase, id: 4080, name: 'legacy.zone-test.example.com.' }
      await Nameserver.destroy({ id: legacy.id })
      await Nameserver.create(legacy)
      await Zone.put({ id: testCase.id, nameservers: [legacy.id, nsA.id] })
      await Nameserver.destroy({ id: legacy.id })
      await Nameserver.create({ ...legacy, deleted: true })

      const served = await Zone.nameserversFor(testCase.id)
      await Nameserver.destroy({ id: legacy.id })
      assert.deepEqual(
        served.map((n) => n.name),
        [nsA.name],
      )
    })

    it('lets a deleted zone list a deleted nameserver, but not go live with it', async () => {
      const gone = { ...testCase, id: 4079, zone: 'gone.zone-test.example.com', deleted: true }
      await Zone.destroy({ id: gone.id })
      try {
        await Zone.create({ ...gone, nameservers: [nsGone.id] })
        assert.ok(await Zone.put({ id: gone.id, nameservers: [nsGone.id, nsA.id] }))
        await assert.rejects(Zone.put({ id: gone.id, deleted: false }), { code: 'STORE_INVALID' })
      } finally {
        await Zone.destroy({ id: gone.id })
      }
    })

    it('refuses a deleted nameserver', async () => {
      await Zone.put({ id: testCase.id, nameservers: [nsA.id, nsB.id] })
      await assert.rejects(Zone.put({ id: testCase.id, nameservers: [nsA.id, nsGone.id] }), {
        code: 'STORE_INVALID',
        message: `nameserver ${nsGone.id} is deleted or does not exist`,
      })
      const [z] = await Zone.get({ id: testCase.id })
      assert.deepEqual(z.nameservers, [nsB.id, nsA.id])
    })

    it('clears assignments', async () => {
      assert.ok(await Zone.put({ id: testCase.id, nameservers: [] }))
      const [z] = await Zone.get({ id: testCase.id })
      assert.deepEqual(z.nameservers, [])
      assert.deepEqual(await Zone.nameserversFor(testCase.id), [])
    })

    it('drops assignments with the zone', async () => {
      const doomed = { ...testCase, id: 4089, zone: 'doomed.example.com', nameservers: [nsA.id] }
      await Zone.destroy({ id: doomed.id })
      await Zone.create(doomed)
      assert.deepEqual((await Zone.get({ id: doomed.id }))[0].nameservers, [nsA.id])

      await Zone.destroy({ id: doomed.id })
      await Zone.create({ ...doomed, nameservers: undefined })
      assert.deepEqual((await Zone.get({ id: doomed.id }))[0].nameservers, [])
      await Zone.destroy({ id: doomed.id })
    })

    it('assigns nothing to a zone that does not exist', async () => {
      const missing = { ...testCase, id: 4089, zone: 'missing.example.com' }
      await Zone.destroy({ id: missing.id })
      assert.equal(await Zone.put({ id: missing.id, nameservers: [nsA.id] }), false)

      await Zone.create(missing)
      assert.deepEqual((await Zone.get({ id: missing.id }))[0].nameservers, [])
      await Zone.destroy({ id: missing.id })
    })

    it('leaves one of two concurrent replacements, not both', async () => {
      await Promise.all([
        Zone.put({ id: testCase.id, nameservers: [nsA.id] }),
        Zone.put({ id: testCase.id, nameservers: [nsB.id] }),
      ])
      const [z] = await Zone.get({ id: testCase.id })
      assert.ok(
        [[nsA.id], [nsB.id]].some((set) => set.join() === z.nameservers.join()),
        z.nameservers.join(),
      )
      await Zone.put({ id: testCase.id, nameservers: [] })
    })
  })

  it('gets zone by name', async () => {
    const g = await Zone.get({ zone: testCase.zone })
    delete g[0].last_modified
    assert.deepEqual(g[0], { ...testCase, serial: g[0].serial, nameservers: [] })
  })

  it('finds a zone by its name in any case, with or without the dot', async () => {
    const g = await Zone.get({ zone: `${testCase.zone.toUpperCase()}.` })
    assert.equal(g[0]?.zone, testCase.zone)
  })

  it('searches zone names and descriptions without regard to case', async () => {
    for (const filter of [
      { search: testCase.zone.toUpperCase() },
      { zone_like: testCase.zone.toUpperCase() },
      { description_like: testCase.description.toUpperCase() },
    ]) {
      const g = await Zone.get({ ...filter, id: testCase.id })
      assert.equal(g[0]?.zone, testCase.zone, JSON.stringify(filter))
    }
  })

  it('changes a zone', async () => {
    assert.ok(await Zone.put({ id: testCase.id, mailaddr: 'toastmaster.example.com.' }))
    const ns = await Zone.get({ id: testCase.id })
    assert.deepEqual(ns[0].mailaddr, 'toastmaster.example.com.')
    assert.ok(await Zone.put({ id: testCase.id, mailaddr: testCase.mailaddr }))
  })

  describe('zone names', () => {
    const other = { ...testCase, id: testCase.id + 1, zone: 'other-name.example.com' }
    const dup = { ...testCase, id: testCase.id + 2, zone: `${testCase.zone.toUpperCase()}.` }

    before(async () => {
      await Zone.destroy({ id: other.id })
      await Zone.destroy({ id: dup.id })
      await Zone.create(other)
    })

    after(async () => {
      await Zone.destroy({ id: other.id })
      await Zone.destroy({ id: dup.id })
    })

    it('rejects a second live zone with the same name', async () => {
      await assert.rejects(Zone.create(dup), /already exists/)
      assert.equal((await Zone.get({ id: dup.id })).length, 0)
    })

    it('rejects a rename onto a live name', async () => {
      await assert.rejects(Zone.put({ id: other.id, zone: testCase.zone }), /already exists/)
      assert.equal((await Zone.get({ id: other.id }))[0].zone, other.zone)
    })

    it('rejects restoring a zone beside a live one with its name', async () => {
      await Zone.delete({ id: other.id })
      await Zone.put({ id: other.id, zone: testCase.zone })
      await assert.rejects(Zone.put({ id: other.id, deleted: false }), /already exists/)
      await assert.rejects(Zone.delete({ id: other.id, deleted: 0 }), /already exists/)
      assert.equal((await Zone.get({ id: other.id, deleted: true }))[0].deleted, true)
      assert.ok(await Zone.put({ id: other.id, description: 'edited', deleted: undefined }))
      assert.equal((await Zone.get({ id: other.id, deleted: true }))[0].deleted, true)
    })
  })

  describe('deletes a zone', async () => {
    it('can delete a zone', async () => {
      assert.ok(await Zone.delete({ id: testCase.id }))
    })
    it('default get does not find deleted zone', async () => {
      let z = await Zone.get({ id: testCase.id })
      assert.equal(z.length, 0)
    })
    it('can get the deleted zone', async () => {
      let z = await Zone.get({ id: testCase.id, deleted: 1 })
      assert.equal(z[0]?.deleted, true)
    })
    it('can restore the zone', async () => {
      await Zone.delete({ id: testCase.id, deleted: 0 })
      let z = await Zone.get({ id: testCase.id })
      assert.equal(z.length, 1)
    })
    it('deletes when deleted is null', async () => {
      await Zone.delete({ id: testCase.id, deleted: null })
      assert.equal((await Zone.get({ id: testCase.id })).length, 0)
      await Zone.delete({ id: testCase.id, deleted: 0 })
    })
  })
})

describe('zone serial', () => {
  const zone = { ...testCase, id: 4078, zone: 'serial.zone-test.example.com', serial: 5 }
  const serial = async () => (await Zone.get({ id: zone.id }))[0].serial

  before(async () => {
    await Zone.destroy({ id: zone.id })
    await Zone.create(zone)
  })

  after(async () => Zone.destroy({ id: zone.id }))

  it('goes up when the zone changes', async () => {
    await Zone.put({ id: zone.id, ttl: zone.ttl + 1 })
    assert.equal(await serial(), 6)
  })

  it('goes up when the nameservers change', async () => {
    await Zone.put({ id: zone.id, nameservers: [nsA.id] })
    assert.equal(await serial(), 7)
  })

  it('stays when nothing changes', async () => {
    await Zone.put({ id: zone.id, ttl: zone.ttl + 1, nameservers: [nsA.id], serial: 7 })
    assert.equal(await serial(), 7)
  })

  it('goes up from the one a client sends back with a change', async () => {
    await Zone.put({ id: zone.id, ttl: zone.ttl, serial: 7 })
    assert.equal(await serial(), 8)
  })

  it('takes a new one as sent', async () => {
    assert.ok(await Zone.put({ id: zone.id, serial: 2024010101 }))
    assert.equal(await serial(), 2024010101)
  })
})
