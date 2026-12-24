import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { describe, it, before, after } from 'node:test'

import User from '../index.js'
import Group from '../../group/index.js'
import Permission from '../../permission/index.js'
import Credentials from '../credentials.js'

import groupJson from '../../group/test/group.json' with { type: 'json' }

// Distinct ids so this never races with index.js, which runs concurrently
const groupCase = { ...groupJson, id: 9002, name: 'usertest-mysql.example.com' }
const upgradeUserId = 9002
const upgradeUser = {
  nt_user_id: upgradeUserId,
  nt_group_id: groupCase.id,
  username: 'upgrade-test',
  email: 'upgrade-test@example.com',
  first_name: 'Upgrade',
  last_name: 'Test',
}
const testPass = 'UpgradeMe!123'
const authCreds = {
  username: `${upgradeUser.username}@${groupCase.name}`,
  password: testPass,
}

const SELF_DESCRIBING = /^\d+\$[0-9a-f]{64}$/

before(async () => {
  await Group.create(groupCase, { ifExists: 'return' })
})

after(async () => {
  await User.destroy({ id: upgradeUserId })
  await Group.destroy({ id: groupCase.id })
  await User.disconnect()
})

async function storedCredentials() {
  const rows = await User.mysql.execute('SELECT password, pass_salt FROM nt_user WHERE nt_user_id = ?', [
    upgradeUserId,
  ])
  return rows[0]
}

// Raw SQL so we can plant the legacy password formats (plain text, SHA-1,
// PBKDF2-5000) that User.create() would hash on the way in.
async function seedUser(password, passSalt) {
  await User.destroy({ id: upgradeUserId })
  await User.mysql.execute(
    'INSERT INTO nt_user (nt_user_id, nt_group_id, username, email, first_name, last_name, password, pass_salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      upgradeUserId,
      upgradeUser.nt_group_id,
      upgradeUser.username,
      upgradeUser.email,
      upgradeUser.first_name,
      upgradeUser.last_name,
      password,
      passSalt,
    ],
  )
}

describe('user (mysql)', function () {
  describe('password upgrade on login', function () {
    after(async () => {
      await User.destroy({ id: upgradeUserId })
    })

    it('upgrades plain text password to self-describing PBKDF2 on login', async () => {
      await seedUser(testPass, null)

      assert.ok(await User.authenticate(authCreds), 'login should succeed')

      const creds = await storedCredentials()
      assert.ok(creds.pass_salt, 'pass_salt should be set after upgrade')
      assert.match(creds.password, SELF_DESCRIBING)

      assert.ok(await User.authenticate(authCreds), 'login should succeed after upgrade')
    })

    it('upgrades SHA1 password to self-describing PBKDF2 on login', async () => {
      // NicTool 2 keys the HMAC on the username without its @group
      const sha1Hash = crypto.createHmac('sha1', upgradeUser.username).update(testPass).digest('hex')
      await seedUser(sha1Hash, null)

      assert.ok(await User.authenticate(authCreds), 'login should succeed with SHA1 hash')

      const creds = await storedCredentials()
      assert.ok(creds.pass_salt, 'pass_salt should be set after upgrade')
      assert.match(creds.password, SELF_DESCRIBING)

      assert.ok(await User.authenticate(authCreds), 'login should succeed after upgrade')
    })

    it('upgrades PBKDF2-5000 to self-describing format on login', async () => {
      const legacySalt = Credentials.generateSalt()
      const legacyHash = await Credentials.hashAuthPbkdf2(testPass, legacySalt, 5000)
      await seedUser(legacyHash, legacySalt)

      assert.ok(await User.authenticate(authCreds), 'login should succeed with legacy PBKDF2')

      const creds = await storedCredentials()
      assert.match(creds.password, SELF_DESCRIBING)
      assert.notEqual(creds.pass_salt, legacySalt, 'salt should be regenerated')

      assert.ok(await User.authenticate(authCreds), 'login should succeed after upgrade')
    })

    it('does not re-hash password already in self-describing format', async () => {
      const salt = Credentials.generateSalt()
      const hash = await Credentials.hashForStorage(testPass, salt)
      await seedUser(hash, salt)

      await User.authenticate(authCreds)

      const creds = await storedCredentials()
      assert.equal(creds.password, hash, 'password should be unchanged')
      assert.equal(creds.pass_salt, salt, 'salt should be unchanged')
    })
  })

  describe('checkPassword', function () {
    after(async () => {
      await User.destroy({ id: upgradeUserId })
    })

    it('reads a legacy SHA1 hash keyed on the bare username, and leaves it', async () => {
      const sha1Hash = crypto.createHmac('sha1', upgradeUser.username).update(testPass).digest('hex')
      await seedUser(sha1Hash, null)

      assert.equal(await User.checkPassword({ id: upgradeUserId, password: testPass }), true)
      assert.equal(await User.checkPassword({ id: upgradeUserId, password: 'wrong' }), false)
      assert.equal((await storedCredentials()).password, sha1Hash)
    })
  })

  it('leaves out the empty names NicTool 2 stored', async () => {
    await seedUser(testPass, null)
    await User.mysql.execute("UPDATE nt_user SET first_name = '', last_name = '' WHERE nt_user_id = ?", [
      upgradeUserId,
    ])

    const [user] = await User.get({ id: upgradeUserId })
    assert.equal('first_name' in user, false)
    assert.equal('last_name' in user, false)
    const login = await User.authenticate(authCreds)
    assert.equal('last_name' in login.user, false)
  })

  it('rolls back the move when its permission change fails', async (t) => {
    await seedUser(testPass, null)
    await User.mysql.execute('DELETE FROM nt_perm WHERE nt_user_id = ?', [upgradeUserId])
    t.mock.method(User.mysql, 'insert', () => ['INSERT INTO nt_perm (no_such_column) VALUES(?)', [1]])
    await assert.rejects(User.put({ id: upgradeUserId, gid: 1, inherit_group_permissions: false }))
    t.mock.restoreAll()
    assert.equal(await Permission.get({ uid: upgradeUserId }), undefined)
    assert.equal((await User.get({ id: upgradeUserId }))[0].gid, groupCase.id)
  })

  it('keeps an explicit permission when the move that drops it fails', async (t) => {
    await seedUser(testPass, null)
    assert.ok(await User.put({ id: upgradeUserId, inherit_group_permissions: false }))
    const perm = await Permission.get({ uid: upgradeUserId })
    const update = User.mysql.update.bind(User.mysql)
    t.mock.method(User.mysql, 'update', (table, ...rest) =>
      table === 'nt_user' ? ['UPDATE nt_user SET no_such_column = 1', []] : update(table, ...rest),
    )
    await assert.rejects(User.put({ id: upgradeUserId, gid: 1, inherit_group_permissions: true }))
    t.mock.restoreAll()
    assert.equal((await Permission.get({ uid: upgradeUserId })).id, perm.id)
    await User.mysql.execute('DELETE FROM nt_perm WHERE nt_user_id = ?', [upgradeUserId])
  })

  it('keeps an explicit permission and its grants when it goes explicit again', async () => {
    await seedUser(testPass, null)
    assert.ok(await User.put({ id: upgradeUserId, inherit_group_permissions: false }))
    const perm = await Permission.get({ uid: upgradeUserId })
    await Permission.put({ id: perm.id, zone: { delete: true } })

    assert.ok(await User.put({ id: upgradeUserId, inherit_group_permissions: false }))
    const again = await Permission.get({ uid: upgradeUserId })
    assert.equal(again.id, perm.id)
    assert.equal(again.zone.delete, true)
    await User.mysql.execute('DELETE FROM nt_perm WHERE nt_user_id = ?', [upgradeUserId])
  })

  it('returns false for a missing user without touching permissions', async () => {
    await User.destroy({ id: upgradeUserId })
    assert.equal(await User.put({ id: upgradeUserId, gid: 1, inherit_group_permissions: false }), false)
    assert.equal(await Permission.get({ uid: upgradeUserId }), undefined)
  })

  it('gives a user fresh permissions when it goes explicit after a revoke', async () => {
    await seedUser(testPass, null)
    assert.ok(await User.put({ id: upgradeUserId, inherit_group_permissions: false }))
    const perm = await Permission.get({ uid: upgradeUserId })
    await Permission.put({ id: perm.id, zone: { delete: true } })
    await Permission.delete({ id: perm.id })

    assert.ok(await User.put({ id: upgradeUserId, inherit_group_permissions: false }))
    const again = await Permission.get({ uid: upgradeUserId })
    assert.equal(again.inherit, false)
    assert.equal(again.zone.delete, false)
    assert.equal(await Permission.get({ uid: upgradeUserId, deleted: true }), undefined)
    await User.mysql.execute('DELETE FROM nt_perm WHERE nt_user_id = ?', [upgradeUserId])
  })
})

describe('mysql username races', () => {
  const second = { ...groupJson, id: 9003, parent_gid: groupCase.id, name: 'usertest-mysql-2.example.com' }
  const ids = [9010, 9011, 9012, 9013]
  const racer = (id, gid) => ({
    id,
    gid,
    username: 'racer',
    email: `racer${id}@example.com`,
    password: testPass,
  })
  const settled = (results) => results.filter((r) => r.status === 'fulfilled').length

  before(async () => {
    await Group.destroy({ id: second.id })
    await Group.create(second)
  })

  after(async () => {
    for (const id of ids) await User.destroy({ id })
    await Group.destroy({ id: second.id })
  })

  it('lets one of several concurrent creates of a login win', async () => {
    const results = await Promise.allSettled(ids.map((id) => User.create(racer(id, groupCase.id))))
    assert.equal(settled(results), 1)
    for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'STORE_CONFLICT')
    assert.equal((await User.get({ username: 'racer', gid: groupCase.id })).length, 1)
    for (const id of ids) await User.destroy({ id })
  })

  it('lets a create or a rename onto the same login win, not both', async () => {
    assert.ok(await User.create(racer(ids[0], second.id)))
    const results = await Promise.allSettled([
      User.create(racer(ids[1], groupCase.id)),
      Group.put({ id: second.id, name: groupCase.name }),
    ])
    assert.equal(settled(results), 1)
    for (const r of results) {
      if (r.status === 'rejected')
        assert.equal(r.reason.message, `username racer@${groupCase.name} is not unique`)
    }
    await User.destroy({ id: ids[0] })
    await Group.put({ id: second.id, name: second.name })
  })
})
