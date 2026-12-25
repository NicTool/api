import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LoginLimit, clientAddress, loginIdentity } from './login-limit.js'

describe('LoginLimit', () => {
  const clock = () => {
    let ms = 0
    return { now: () => ms, advance: (sec) => (ms += sec * 1000) }
  }

  it('refuses an account at an address past its attempts, until the window ends', () => {
    const time = clock()
    const limit = new LoginLimit({ attempts: 3, window: 60, now: time.now })
    for (let i = 0; i < 3; i++) assert.equal(limit.attempt('192.0.2.1', 'nt@g'), 0)
    assert.equal(limit.attempt('192.0.2.1', 'nt@g'), 60)
    assert.equal(limit.attempt('192.0.2.2', 'nt@g'), 0)
    assert.equal(limit.attempt('192.0.2.1', 'other@g'), 0)

    time.advance(45)
    assert.equal(limit.attempt('192.0.2.1', 'nt@g'), 15)
    time.advance(15)
    assert.equal(limit.attempt('192.0.2.1', 'nt@g'), 0)
  })

  it('uncounts a released guess, and only that one', () => {
    const limit = new LoginLimit({ attempts: 2 })
    limit.attempt('192.0.2.1', 'nt@g')
    limit.attempt('192.0.2.1', 'nt@g')
    limit.release('192.0.2.1', 'nt@g')
    assert.equal(limit.attempt('192.0.2.1', 'nt@g'), 0)
    assert.ok(limit.attempt('192.0.2.1', 'nt@g') > 0)
  })

  it('counts an IPv6 /64, and a mapped IPv4 address, as one client', () => {
    const limit = new LoginLimit({ attempts: 2 })
    limit.attempt('2001:db8:1:2::a', 'nt@g')
    limit.attempt('2001:db8:1:2:ffff:1:2:3', 'nt@g')
    assert.ok(limit.attempt('2001:0db8:0001:0002::1', 'nt@g') > 0)
    assert.equal(limit.attempt('2001:db8:1:3::a', 'nt@g'), 0)

    limit.attempt('192.0.2.1', 'nt@g')
    limit.attempt('::ffff:192.0.2.1', 'nt@g')
    assert.ok(limit.attempt('192.0.2.1', 'nt@g') > 0)
  })

  it('limits one client across many accounts', () => {
    const limit = new LoginLimit({ attempts: 2 })
    for (let i = 0; i < 20; i++) assert.equal(limit.attempt('192.0.2.1', `u${i}@g`), 0)
    assert.ok(limit.attempt('192.0.2.1', 'fresh@g') > 0)
    assert.equal(limit.attempt('192.0.2.2', 'fresh@g'), 0)
  })

  it('holds no more than maxEntries, dropping the oldest', () => {
    const limit = new LoginLimit({ attempts: 1, maxEntries: 4 })
    limit.attempt('192.0.2.1', 'a@g')
    for (let i = 2; i < 6; i++) limit.attempt(`192.0.2.${i}`, 'a@g')
    assert.equal(limit.attempt('192.0.2.1', 'a@g'), 0)
    assert.ok(limit.attempt('192.0.2.5', 'a@g') > 0)
  })
})

describe('loginIdentity', () => {
  it('names one account however the login spells it', () => {
    const forms = ['nt@Example', 'NT@example', 'nt @example ', 'nt@EXAMPLE']
    assert.deepEqual(new Set(forms.map((f) => loginIdentity(f, 'NicTool'))), new Set(['nt@example']))
    assert.equal(loginIdentity('nt', 'NicTool'), loginIdentity('nt@nictool', 'NicTool'))
  })
})

describe('clientAddress', () => {
  const request = (remoteAddress, forwarded) => ({
    info: { remoteAddress },
    headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
  })

  it("takes a trusted proxy's word for the client", () => {
    assert.equal(clientAddress(request('127.0.0.1', '192.0.2.7')), '192.0.2.7')
    assert.equal(clientAddress(request('::1', '198.51.100.1, 192.0.2.7')), '192.0.2.7')
    assert.equal(clientAddress(request('10.0.0.5', '192.0.2.7'), ['10.0.0.5']), '192.0.2.7')
  })

  it('ignores X-Forwarded-For from anyone else', () => {
    assert.equal(clientAddress(request('203.0.113.9', '192.0.2.7')), '203.0.113.9')
    assert.equal(clientAddress(request('127.0.0.1')), '127.0.0.1')
  })

  it('trusts a mapped IPv4 proxy address as its plain form', () => {
    assert.equal(clientAddress(request('::ffff:127.0.0.1', '192.0.2.7')), '192.0.2.7')
  })
})
