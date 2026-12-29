import fs from 'node:fs'

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as RR from '@nictool/dns-resource-record'

import { assertRenameFits, checkPut, checkRecord, mergeChanges, renamedOwner } from './base.js'

async function put(current, changes, zone) {
  const target = mergeChanges(current, changes)
  await checkPut(current, target, changes, async () => zone)
  return target
}

describe('zone_record checkPut', () => {
  // as the API takes it: the covered type and times as text
  const rrsig = {
    ...new RR.RRSIG(null).getCanonical(),
    'type covered': 'A',
    'signature expiration': '20030212123200',
    'signature inception': '20030113123200',
  }
  delete rrsig.class

  it('checks an RRSIG edit against its own owner', async () => {
    assert.equal((await put(rrsig, { signature: 'BAUG' })).signature, 'BAUG')
    await assert.rejects(put(rrsig, { 'signers name': 'other.example.' }), { code: 'STORE_INVALID' })
  })

  it('checks an RRSIG edit against a relative owner under its zone', async () => {
    const www = { ...rrsig, owner: 'www', labels: 3 }
    assert.equal((await put(www, { signature: 'BAUG' }, 'example.com')).signature, 'BAUG')
    await assert.rejects(put(www, { 'signers name': 'other.example.' }, 'example.com'), {
      code: 'STORE_INVALID',
    })
  })

  it('takes rdata sent back as stored, even when it is invalid', async () => {
    const a = { id: 1, zid: 1, owner: 'a.example.com.', ttl: 300, type: 'A', address: '1.2.3' }
    assert.equal((await put(a, { ...a, ttl: 600 })).ttl, 600)
    await assert.rejects(put(a, { ...a, address: '1.2.4' }), { code: 'STORE_INVALID' })
  })

  it('refuses the text "undefined" for a field the record lacks', async () => {
    const { flags, ...naptr } = JSON.parse(fs.readFileSync('lib/zone_record/test/rrs/naptr.json'))
    await assert.rejects(put(naptr, { flags: 'undefined' }), { code: 'STORE_INVALID' })
  })

  it('takes an RRSIG sent whole with a type number and times in seconds', async () => {
    const rrsig = { ...new RR.RRSIG(null).getCanonical() }
    delete rrsig.class
    const later = { ...rrsig, 'signature expiration': rrsig['signature expiration'] + 86400 }
    assert.equal((await put(rrsig, later))['signature expiration'], later['signature expiration'])
  })
})

describe('zone_record checkRecord', () => {
  const rrsig = { ...new RR.RRSIG(null).getCanonical() }
  delete rrsig.class

  it('takes packed fields that store as the same rdata', () => {
    checkRecord(rrsig)
    checkRecord({ ...rrsig, 'type covered': 'TYPE1' })
    const { signature } = rrsig
    checkRecord({ ...rrsig, signature: `${signature.slice(0, 20)} ${signature.slice(20)}` })
  })

  it('takes a NAPTR without a regexp, which reads back empty', () => {
    const { regexp, ...naptr } = JSON.parse(fs.readFileSync('lib/zone_record/test/rrs/naptr.json'))
    assert.ok(regexp)
    checkRecord(naptr)
  })

  it('refuses packed fields that store as different rdata', () => {
    const naptr = JSON.parse(fs.readFileSync('lib/zone_record/test/rrs/naptr.json'))
    assert.throws(() => checkRecord({ ...naptr, service: "SIP+D2U','x" }), {
      code: 'STORE_INVALID',
      message: /NAPTR: service can't be stored as given/,
    })
  })

  it('names the field when the stored rdata is no longer a valid record', () => {
    const soa = { ...new RR.SOA(null).getCanonical(), rname: "a','b.example.com." }
    delete soa.class
    assert.throws(() => checkRecord(soa), {
      code: 'STORE_INVALID',
      message: /SOA: rname can't be stored as given/,
    })
  })
})

describe('zone_record renamedOwner', () => {
  const move = (owner) => renamedOwner(owner, 'example.com', 'Example.ORG.')

  it('moves a name at or under the old zone, keeping its form', () => {
    assert.equal(move('www.example.com.'), 'www.example.org.')
    assert.equal(move('Mail.EXAMPLE.com.'), 'Mail.example.org.')
    assert.equal(move('example.com.'), 'example.org.')
    assert.equal(move('www.example.com'), 'www.example.org')
    assert.equal(move('example.com'), 'example.org')
  })

  it('leaves relative names, the apex marker, and names outside the zone', () => {
    for (const owner of ['www', '@', '', 'www.legacy.example.', 'notexample.com.', 'example.com.au.']) {
      assert.equal(move(owner), owner)
    }
  })
})

describe('zone_record assertRenameFits', () => {
  const rec = (id, owner, type, fields = {}) => ({ id, zid: 1, owner, ttl: 300, type, ...fields })

  it('takes a rename of relative owners', async () => {
    const records = [
      rec(1, 'www', 'A', { address: '192.0.2.1' }),
      rec(2, '@', 'MX', { exchange: 'mx', preference: 10 }),
    ]
    await assertRenameFits(records, 'example.com', 'example.org')
  })

  it('takes a rename of absolute owners, which move with it', async () => {
    const records = [rec(1, 'www.example.com.', 'A', { address: '192.0.2.1' })]
    await assertRenameFits(records, 'example.com', 'example.org')
  })

  it('refuses a rename that puts a CNAME at the apex', async () => {
    const records = [rec(1, 'example.org', 'CNAME', { cname: 'elsewhere.example.' })]
    await assert.rejects(assertRenameFits(records, 'example.com', 'example.org'), { message: /apex/ })
  })

  it('refuses a rename that lands a relative owner on a CNAME', async () => {
    const records = [
      rec(1, 'www', 'A', { address: '192.0.2.1' }),
      rec(2, 'www.example.com.', 'CNAME', { cname: 'elsewhere.example.' }),
    ]
    await assert.rejects(assertRenameFits(records, 'sub.example.com', 'example.com'), {
      code: 'STORE_CONFLICT',
    })
  })

  it('leaves alone a record that already did not fit, and deleted ones', async () => {
    const records = [
      rec(1, 'www.legacy.example.', 'A', { address: '192.0.2.1' }),
      rec(2, 'www.example.com.', 'A', { address: '192.0.2.2', deleted: true }),
    ]
    await assertRenameFits(records, 'example.com', 'example.org')
  })
})
