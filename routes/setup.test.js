import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it, mock } from 'node:test'

import { init } from './index.js'
import userCase from './test/user.json' with { type: 'json' }
import groupCase from './test/group.json' with { type: 'json' }

import User from '../lib/user/index.js'
import Group from '../lib/group/index.js'

let server
const admin = {
  username: 'setup-admin',
  email: 'setup-admin@example.com',
  password: 'Wh@tA-Decent#P6ssw0rd',
}

before(async () => {
  await Group.create(groupCase, { ifExists: 'return' })
  await User.create(userCase, { ifExists: 'return' })
  server = await init()
})

afterEach(() => mock.restoreAll())

after(async () => {
  for (const user of await User.get({ username: admin.username })) await User.destroy({ id: user.id })
  await server.stop()
})

describe('setup routes', () => {
  it('GET /setup needs no session, and is done once users exist', async () => {
    const res = await server.inject({ method: 'GET', url: '/setup' })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.result, { setup: { needed: false } })
  })

  it('POST /setup is refused once users exist, without logging an error', async () => {
    const logged = mock.method(console, 'error', () => {})
    const res = await server.inject({ method: 'POST', url: '/setup', payload: admin })
    assert.equal(res.statusCode, 409)
    assert.equal((await User.get({ username: admin.username })).length, 0)
    assert.equal(logged.mock.callCount(), 0)
  })

  it('a server fault is still logged', async () => {
    const logged = mock.method(console, 'error', () => {})
    mock.method(User, 'count', async () => {
      throw new Error('store unreachable')
    })
    const res = await server.inject({ method: 'GET', url: '/setup' })
    assert.equal(res.statusCode, 500)
    assert.ok(logged.mock.calls.some((c) => /store unreachable/.test(c.arguments.join(' '))))
  })

  it('POST /setup checks the password', async () => {
    mock.method(User, 'count', async () => 0)
    const payload = { ...admin, password: 'short' }
    const res = await server.inject({ method: 'POST', url: '/setup', payload })
    assert.equal(res.statusCode, 400)
  })

  it('POST /setup on an empty store creates an admin who can log in', async () => {
    mock.method(User, 'count', async () => 0)
    const res = await server.inject({ method: 'POST', url: '/setup', payload: admin })
    assert.equal(res.statusCode, 201)
    const { user, group } = res.result
    mock.restoreAll()

    assert.equal((await User.get({ id: user.id }))[0].is_admin, true)
    const login = await server.inject({
      method: 'POST',
      url: '/session',
      payload: { username: `${admin.username}@${group.name}`, password: admin.password },
    })
    assert.equal(login.statusCode, 200)
  })
})
