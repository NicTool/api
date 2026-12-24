import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// An empty store of its own, whichever backend the run is for: the shared test
// store always holds users. The store is picked at import, so set it first.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-setup-'))
process.env.NICTOOL_DATA_STORE = 'json'
process.env.NICTOOL_DATA_STORE_PATH = tmp

const { createAdmin, needed } = await import('./setup.js')
const { default: Group } = await import('./group/index.js')
const { default: User } = await import('./user/index.js')

after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const account = (username) => ({
  username,
  email: `${username}@example.com`,
  password: 'Wh@tA-Decent#P6ssw0rd',
})

describe('setup', () => {
  it('is needed while the store has no users', async () => {
    assert.equal(await needed(), true)
  })

  it('creates the root group and an admin who can log in', async () => {
    const created = await createAdmin(account('first'))
    assert.equal(created.user.username, 'first')
    assert.equal(created.group.name, 'NicTool')

    const [group] = await Group.get({ id: created.group.id })
    assert.equal(group.parent_gid, 0)
    assert.equal(group.permissions.zone.delete, true)
    assert.equal(group.permissions.self_write, true)

    const [user] = await User.get({ id: created.user.id })
    assert.equal(user.is_admin, true)
    assert.equal(user.inherit_group_permissions, true)

    const login = await User.authenticate({ username: 'first', password: account('x').password })
    assert.equal(login?.user.id, created.user.id)
    assert.equal(await needed(), false)
  })

  it('is refused once a user exists', async () => {
    await assert.rejects(createAdmin(account('second')), { code: 'STORE_CONFLICT' })
  })

  it('stays closed when every user is deleted', async () => {
    const [user] = await User.get({ username: 'first' })
    await User.delete({ id: user.id })
    assert.equal(await needed(), false)
    await assert.rejects(createAdmin(account('third')), { code: 'STORE_CONFLICT' })
  })

  it('uses a root group that already exists', async () => {
    fs.rmSync(path.join(tmp, 'user.json'))
    const created = await createAdmin(account('fourth'))
    assert.equal(created.group.name, 'NicTool')
    assert.equal((await Group.get({ parent_gid: 0 })).length, 1)
  })

  it('lets only one of two racing requests through', async () => {
    fs.rmSync(path.join(tmp, 'user.json'))
    const results = await Promise.allSettled([createAdmin(account('one')), createAdmin(account('two'))])
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
  })
})
