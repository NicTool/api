import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, before, after, beforeEach } from 'node:test'

import GroupRepoFile from '../group/store/file.js'
import NameserverRepoFile from '../nameserver/store/file.js'
import PermissionRepoFile from '../permission/store/file.js'
import SessionRepoFile from '../session/store/file.js'
import Credentials from '../user/credentials.js'
import UserRepoFile from '../user/store/file.js'
import ZoneRepoFile from '../zone/store/file.js'
import ZoneRecordRepoFile from '../zone_record/store/file.js'
import FileStore, { nextId, resolveCodec } from './file.js'
import { seed } from '../../test/seed.js'

const envKeys = ['NICTOOL_DATA_STORE', 'NICTOOL_DATA_STORE_PATH', 'NICTOOL_CONF_DIR']

describe('file store', () => {
  const savedEnv = {}
  let tmp

  it('allocates after the highest existing id', () => {
    assert.equal(nextId([]), 1)
    assert.equal(nextId([{ id: 9 }, { id: 2 }, {}]), 10)
    assert.equal(nextId([{ id: 9 }], 12), 13)
    assert.equal(nextId([{ id: null }, { id: 'x' }, { id: 4 }]), 5)
    assert.throws(() => nextId([{ id: 0xffffffff }]), /id space exhausted/)
  })

  before(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-filestore-'))
  })

  after(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val !== undefined) process.env[key] = val
      else delete process.env[key]
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  beforeEach(() => {
    for (const key of envKeys) delete process.env[key]
    // NICTOOL_CONF_DIR points somewhere without an api.json, so storeConfig
    // resolves purely from the env vars each test sets.
    process.env.NICTOOL_CONF_DIR = path.join(tmp, 'no-such-conf')
    process.env.NICTOOL_DATA_STORE_PATH = tmp
  })

  it(`writes .json for a json store and .toml for a toml store`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    await seed(new FileStore('zone'), 'zone', [{ id: 1 }])
    assert.equal(fs.existsSync(path.join(tmp, 'zone.json')), true)

    process.env.NICTOOL_DATA_STORE = 'toml'
    await seed(new FileStore('zone'), 'zone', [{ id: 1 }])
    assert.equal(fs.existsSync(path.join(tmp, 'zone.toml')), true)
  })

  it(`round-trips rows through the json codec`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    const store = new FileStore('rt')

    await seed(store, 'rt', [{ id: 1, zone: 'example.com', deleted: false }])

    assert.deepEqual(await store.load('rt'), [{ id: 1, zone: 'example.com', deleted: false }])
  })

  it(`preserves null through json, which TOML cannot`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    const jsonStore = new FileStore('nulls')
    await seed(jsonStore, 'nulls', [{ id: 1, last_publish: null }])

    const [jsonRow] = await jsonStore.load('nulls')
    assert.equal(jsonRow.last_publish, null, 'json keeps the null')

    process.env.NICTOOL_DATA_STORE = 'toml'
    const tomlStore = new FileStore('nulls')
    await seed(tomlStore, 'nulls', [{ id: 1, last_publish: null }])

    const [tomlRow] = await tomlStore.load('nulls')
    assert.equal(tomlRow.last_publish, undefined, 'toml drops it — hence the repair in the zone store')
  })

  it(`returns an empty list when the file does not exist`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    assert.deepEqual(await new FileStore('absent').load('absent'), [])
  })

  it(`returns an empty list when the key is missing or not an array`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    fs.writeFileSync(path.join(tmp, 'odd.json'), JSON.stringify({ odd: 'not-an-array' }))

    assert.deepEqual(await new FileStore('odd').load('odd'), [])
  })

  it(`creates missing parent directories on write`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    process.env.NICTOOL_DATA_STORE_PATH = path.join(tmp, 'deep', 'nested')

    await seed(new FileStore('zone'), 'zone', [{ id: 1 }])

    assert.equal(fs.existsSync(path.join(tmp, 'deep', 'nested', 'zone.json')), true)
  })

  it(`fails loudly rather than writing inside the package when no path is set`, async () => {
    process.env.NICTOOL_DATA_STORE = 'json'
    delete process.env.NICTOOL_DATA_STORE_PATH

    await assert.rejects(() => new FileStore('zone').load('zone'), /no path is configured/)
  })

  it(`defaults to the json codec for an unrecognized type`, () => {
    process.env.NICTOOL_DATA_STORE = 'nonsense'
    assert.equal(resolveCodec().ext, 'json')
  })

  for (const type of ['json', 'toml']) {
    it(`never lets a ${type} load read a half-written file`, async (t) => {
      process.env.NICTOOL_DATA_STORE = type
      const store = new FileStore('torn')
      const rows = Array.from({ length: 50 }, (_, id) => ({ id, owner: `host${id}.example.com.` }))
      await seed(store, 'torn', rows)

      const rename = fsp.rename
      let seen
      t.mock.method(fsp, 'rename', async (from, to) => {
        seen = await store.load('torn').then(
          (r) => r.length,
          (err) => err.message,
        )
        await rename(from, to)
      })
      await seed(store, 'torn', [...rows, { id: 50, owner: 'new.example.com.' }])

      assert.equal(seen, rows.length)
      assert.equal((await store.load('torn')).length, rows.length + 1)
      assert.deepEqual(
        fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')),
        [],
      )
    })

    it(
      `creates a ${type} file readable only by its owner`,
      { skip: process.platform === 'win32' },
      async () => {
        process.env.NICTOOL_DATA_STORE = type
        const store = new FileStore('private')
        await seed(store, 'private', [{ id: 1 }])
        assert.equal(fs.statSync(store.filePath).mode & 0o777, 0o600)
      },
    )

    it(`keeps the mode of an existing ${type} file`, { skip: process.platform === 'win32' }, async () => {
      process.env.NICTOOL_DATA_STORE = type
      const store = new FileStore('moded')
      await seed(store, 'moded', [{ id: 1 }])
      fs.chmodSync(store.filePath, 0o664)
      await seed(store, 'moded', [{ id: 2 }])
      assert.equal(fs.statSync(store.filePath).mode & 0o777, 0o664)
    })

    it(`serializes ${type} id allocation and does not reuse a destroyed id`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      const store = new GroupRepoFile()
      const ids = await Promise.all(
        Array.from({ length: 20 }, (_, index) => store.create({ name: `group-${index}.example` })),
      )

      assert.deepEqual(
        [...ids].sort((a, b) => a - b),
        Array.from({ length: 20 }, (_, index) => index + 1),
      )
      await store.destroy({ id: 20 })
      assert.equal(await store.create({ name: 'after-destroy.example' }), 21)
    })

    it(`keeps ${type} users created while a permission is added to a user`, async (t) => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `user.${type}`), { force: true })
      await seed(new FileStore('group'), 'group', [{ id: 1, name: 'one.example' }])
      const users = new UserRepoFile()
      const uid = await users.create({ gid: 1, username: 'holder', email: 'holder@example.com' })

      // the users are created once the permission create has read the user file
      const read = FileStore.prototype._read
      const racers = []
      t.mock.method(FileStore.prototype, '_read', async function (file) {
        const data = await read.call(this, file)
        if (racers.length === 0 && file.endsWith(`user.${type}`)) {
          for (let index = 0; index < 5; index++) {
            racers.push(
              users.create({ gid: 1, username: `racer-${index}`, email: `racer-${index}@example.com` }),
            )
          }
        }
        return data
      })

      const permId = await new PermissionRepoFile().create({ uid, gid: 1, zone: { create: true } })
      const created = await Promise.all(racers)
      t.mock.restoreAll()

      const stored = await new FileStore('user').load('user')
      assert.deepEqual(
        stored.map((user) => user.id).sort((a, b) => a - b),
        [uid, ...created].sort((a, b) => a - b),
      )
      assert.equal(stored.find((user) => user.id === uid).permissions.id, permId)
    })

    // a user needs its group to exist
    const groupOne = () => seed(new FileStore('group'), 'group', [{ id: 1, name: 'one.example' }])

    for (const [entity, Repo, make, changes] of [
      ['group', GroupRepoFile, (i) => ({ name: `racer-${i}.example` }), { put: { name: 'renamed.example' } }],
      ['nameserver', NameserverRepoFile, (i) => ({ gid: 1, name: `ns${i}.example.` }), { put: { ttl: 7 } }],
      [
        'session',
        SessionRepoFile,
        (i) => ({ uid: 1, session: `racer-${i}` }),
        { put: { session: 'renamed' } },
      ],
      [
        'user',
        UserRepoFile,
        (i) => ({ gid: 1, username: `racer-${i}`, email: `racer-${i}@example.com` }),
        { put: { email: 'renamed@example.com' } },
      ],
      [
        'zone',
        ZoneRepoFile,
        (i) => ({ gid: 1, zone: `racer${i}.example.` }),
        { put: { description: 'renamed' } },
      ],
      [
        'zone_record',
        ZoneRecordRepoFile,
        (i) => ({ zid: 1, owner: `racer${i}.example.`, type: 'A', address: '192.0.2.1' }),
        { put: { ttl: 9 } },
      ],
    ]) {
      const ops = [
        ['put', (repo, id) => repo.put({ id, ...changes.put })],
        ['delete', (repo, id) => repo.delete({ id })],
      ]
      if (entity !== 'session') ops.push(['destroy', (repo, id) => repo.destroy({ id })])

      for (const [label, change] of ops) {
        it(`keeps ${type} ${entity} rows created during a ${label}`, async (t) => {
          process.env.NICTOOL_DATA_STORE = type
          fs.rmSync(path.join(tmp, `${entity}.${type}`), { force: true })
          if (entity === 'user') await groupOne()
          const repo = new Repo()
          const id = await repo.create(make('target'))

          // the rows are created once the change has read the file
          const read = FileStore.prototype._read
          const racers = []
          t.mock.method(FileStore.prototype, '_read', async function (file) {
            const data = await read.call(this, file)
            if (racers.length === 0 && file.endsWith(`${entity}.${type}`)) {
              for (let index = 0; index < 5; index++) racers.push(repo.create(make(index)))
            }
            return data
          })

          assert.equal(await change(repo, id), true)
          assert.equal(racers.length, 5)
          const created = await Promise.all(racers)
          t.mock.restoreAll()

          const stored = (await new FileStore(entity).load(entity)).map((row) => row.id)
          for (const rowId of created) assert.ok(stored.includes(rowId), `${entity} ${rowId} survives`)
        })
      }
    }

    it(`gives a ${type} user fresh permissions when it goes explicit after a revoke`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `user.${type}`), { force: true })
      await groupOne()
      const users = new UserRepoFile()
      const permissions = new PermissionRepoFile()
      const uid = await users.create({ gid: 1, username: 'again', email: 'again@example.com' })
      assert.ok(await users.put({ id: uid, inherit_group_permissions: false }))
      const { id } = await permissions.get({ uid })
      assert.ok(await permissions.put({ id, zone: { delete: true } }))
      assert.ok(await permissions.delete({ id }))

      assert.ok(await users.put({ id: uid, inherit_group_permissions: false }))
      const perm = await permissions.get({ uid })
      assert.equal(perm.inherit, false)
      assert.equal(perm.zone.delete, false)
    })

    it(`keeps a live ${type} permission's id when its user goes explicit`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `user.${type}`), { force: true })
      await groupOne()
      const users = new UserRepoFile()
      const permissions = new PermissionRepoFile()
      const uid = await users.create({ gid: 1, username: 'live', email: 'live@example.com' })
      const id = await permissions.create({ uid, inherit: true })

      assert.ok(await users.put({ id: uid, inherit_group_permissions: false }))
      const perm = await permissions.get({ uid })
      assert.equal(perm.id, id)
      assert.equal(perm.inherit, false)
    })

    it(`gives a ${type} user a new permission id when it goes explicit after a revoke`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['user', 'group', 'permission']) {
        fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      }
      await groupOne()
      const users = new UserRepoFile()
      const permissions = new PermissionRepoFile()
      const first = await users.create({ gid: 1, username: 'first', email: 'first@example.com' })
      const second = await users.create({ gid: 1, username: 'second', email: 'second@example.com' })
      await permissions.create({ uid: first, id: second, inherit: false })
      const id = await permissions.create({ uid: second, id: second + 1000, inherit: false })
      assert.ok(await permissions.delete({ id }))

      assert.ok(await users.put({ id: second, inherit_group_permissions: false }))
      const regranted = await permissions.get({ uid: second })
      assert.notEqual(regranted.id, id)
      assert.notEqual(regranted.id, second)
      assert.equal(await permissions.delete({ id }), false)
      assert.equal((await permissions.get({ uid: first })).id, second)
    })

    const duplicate = [
      [
        new FileStore('user'),
        'user',
        [
          { id: 1, gid: 1, username: 'one', permissions: { id: 1, name: 'first' } },
          { id: 2, gid: 1, username: 'two', permissions: { id: 1, name: 'second' } },
        ],
      ],
    ]

    for (const [label, owner, rows, act] of [
      ['group create', 'group', [], () => new GroupRepoFile().create({ name: 'one.example' })],
      [
        'user create',
        'user',
        [[new FileStore('group'), 'group', [{ id: 1, name: 'one.example' }]]],
        () => new UserRepoFile().create({ gid: 1, username: 'one', inherit_group_permissions: false }),
      ],
      [
        'user going explicit',
        'user',
        [[new FileStore('user'), 'user', [{ id: 1, gid: 1, username: 'one' }]]],
        () => new UserRepoFile().put({ id: 1, inherit_group_permissions: false }),
      ],
      ['migration', 'user', duplicate, () => new PermissionRepoFile().migrate()],
    ]) {
      it(`rejects an explicit ${type} permission id reserved by a ${label}`, async (t) => {
        process.env.NICTOOL_DATA_STORE = type
        for (const name of ['user', 'group', 'permission']) {
          fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
        }
        for (const [store, key, seeded] of rows) await seed(store, key, seeded)
        const permissions = new PermissionRepoFile()
        const target = owner === 'user' ? { gid: 777 } : { uid: 777 }
        const allocateId = PermissionRepoFile.prototype.allocateId
        const write = FileStore.prototype._write
        let race
        t.mock.method(PermissionRepoFile.prototype, 'allocateId', async function (id) {
          const allocated = await allocateId.call(this, id)
          if (id === undefined && race === undefined) {
            race = permissions.create({ id: allocated, ...target, name: 'racer' })
          }
          return allocated
        })
        t.mock.method(FileStore.prototype, '_write', async function (file, data) {
          if (race && file.endsWith(`${owner}.${type}`)) {
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          return write.call(this, file, data)
        })

        await act()
        await assert.rejects(race, { code: 'STORE_CONFLICT' })
        assert.deepEqual(await new FileStore('permission').load('permission'), [])
      })
    }

    const seedAll = async ({ users = [], groups = [], standalone = [] }) => {
      fs.rmSync(path.join(tmp, `permission.${type}`), { force: true })
      await seed(new FileStore('user'), 'user', users)
      await seed(new FileStore('group'), 'group', groups)
      await seed(new FileStore('permission'), 'permission', standalone)
    }
    const heldBy = async () => {
      const held = {}
      for (const { permissions: perm } of await new FileStore('user').load('user'))
        held[perm?.name] = perm?.id
      for (const { permissions: perm } of await new FileStore('group').load('group'))
        held[perm?.name] = perm?.id
      for (const perm of await new FileStore('permission').load('permission')) held[perm.name] = perm.id
      return held
    }

    for (const [label, rows] of [
      [
        'a user over a group',
        {
          users: [{ id: 1, gid: 1, username: 'a', permissions: { id: 1, name: 'keeper' } }],
          groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'moved' } }],
        },
      ],
      [
        'a standalone over a group',
        {
          groups: [{ id: 7, name: 'b', permissions: { id: 7, name: 'moved' } }],
          standalone: [{ id: 7, name: 'keeper', uid: 7 }],
        },
      ],
      [
        'a user over a standalone',
        {
          users: [{ id: 5, gid: 1, username: 'a', permissions: { id: 5, name: 'keeper' } }],
          standalone: [{ id: 5, name: 'moved', gid: 5 }],
        },
      ],
      [
        'the first of two users',
        {
          users: [
            { id: 1, gid: 1, username: 'a', permissions: { id: 9, name: 'keeper' } },
            { id: 9, gid: 1, username: 'b', permissions: { id: 9, name: 'moved' } },
          ],
        },
      ],
    ]) {
      it(`keeps a repeated ${type} permission id with ${label}`, async () => {
        process.env.NICTOOL_DATA_STORE = type
        await seedAll(rows)
        const permissions = new PermissionRepoFile()
        const { keeper: id } = await heldBy()

        await permissions.migrate()

        const { keeper, moved } = await heldBy()
        assert.equal(keeper, id)
        assert.equal(moved, id + 1)
        assert.equal((await permissions.get({ id })).name, 'keeper')
        assert.equal((await permissions.get({ id: moved })).name, 'moved')
        assert.ok(await permissions.destroy({ id }))
        assert.equal(await permissions.destroy({ id }), false)
        assert.equal((await heldBy()).moved, moved)
      })
    }

    for (const [label, remove] of [
      ['destroyed', (users) => users.destroy({ id: 1 })],
      ['inheriting again', (users) => users.put({ id: 1, inherit_group_permissions: true })],
    ]) {
      it(`keeps a stale ${type} id off the group once the user is ${label}`, async () => {
        process.env.NICTOOL_DATA_STORE = type
        await seedAll({
          users: [{ id: 1, gid: 1, username: 'a', permissions: { id: 1, name: 'user' } }],
          groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'group' } }],
        })
        const permissions = new PermissionRepoFile()

        await permissions.migrate()
        await remove(new UserRepoFile())

        assert.equal(await permissions.get({ id: 1 }), undefined)
        assert.equal(await permissions.delete({ id: 1 }), false)
        assert.equal(await permissions.destroy({ id: 1 }), false)
        assert.equal((await permissions.get({ gid: 1 })).name, 'group')
      })
    }

    it(`keeps a ${type} id the user lost before migrating off the group`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        users: [{ id: 1, gid: 1, username: 'a' }],
        groups: [
          { id: 1, name: 'b', permissions: { id: 1, name: 'group' } },
          { id: 2, name: 'c', permissions: { id: 2, name: 'other' } },
        ],
      })
      const permissions = new PermissionRepoFile()

      await permissions.migrate()
      assert.deepEqual(await heldBy(), { undefined: undefined, group: 3, other: 4 })
      for (const id of [1, 2]) {
        assert.equal(await permissions.get({ id }), undefined)
        assert.equal(await permissions.delete({ id }), false)
        assert.equal(await permissions.destroy({ id }), false)
      }
      assert.equal((await permissions.get({ gid: 1 })).id, 3)
    })

    it(`never reissues a ${type} id migration gave a group`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({ groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'group' } }] })
      const permissions = new PermissionRepoFile()

      await permissions.migrate()
      assert.ok(await permissions.destroy({ id: 2 }))
      assert.equal(await permissions.create({ gid: 1, name: 'next' }), 3)
    })

    it(`renumbers ${type} groups once`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({ groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'group' } }] })
      const permissions = new PermissionRepoFile()

      await permissions.migrate()
      const { group: id } = await heldBy()
      const gid = await new GroupRepoFile().create({ name: 'c.example' })
      const created = (await permissions.get({ gid })).id
      await new PermissionRepoFile().migrate()

      assert.equal((await heldBy()).group, id)
      assert.equal((await permissions.get({ gid })).id, created)
    })

    it(`marks an empty ${type} store migrated`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['user', 'group', 'permission']) {
        fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      }
      await new PermissionRepoFile().migrate()

      const gid = await new GroupRepoFile().create({ name: 'first.example' })
      const { id } = await new PermissionRepoFile().get({ gid })
      await new PermissionRepoFile().migrate()
      assert.equal((await new PermissionRepoFile().get({ gid })).id, id)
    })

    it(`gives a ${type} group read after a migration its own id`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        users: [{ id: 1, gid: 1, username: 'a', permissions: { id: 1, name: 'user' } }],
        groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'group' } }],
      })
      const permissions = new PermissionRepoFile()

      await permissions.migrate()
      assert.ok(await permissions.delete({ id: (await permissions.get({ gid: 1 })).id }))

      assert.equal((await permissions.get({ uid: 1 })).name, 'user')
      assert.equal(await permissions.get({ gid: 1 }), undefined)
    })

    it(`records the highest inline ${type} permission id when it migrates`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        users: [
          { id: 1, gid: 1, username: 'a', permissions: { id: 1, name: 'one' } },
          { id: 2, gid: 1, username: 'b', permissions: { id: 2, name: 'two' } },
          { id: 3, gid: 1, username: 'c' },
        ],
      })
      const permissions = new PermissionRepoFile()

      await permissions.migrate()
      assert.ok(await permissions.destroy({ id: 2 }))
      assert.equal(await permissions.create({ uid: 3, name: 'next' }), 4)
    })

    for (const [label, userLast, groupLast] of [
      ['a user file', 9, 6],
      ['a group file', 4, 9],
    ]) {
      it(`keeps ${type} ids retired from ${label} out of the sequence`, async () => {
        process.env.NICTOOL_DATA_STORE = type
        await seedAll({
          users: [{ id: 1, gid: 1, username: 'a', permissions: { id: 1, name: 'user' } }],
          groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'group' } }],
        })
        const retire = (lastId) => (rows, data) => {
          data.last_id = lastId
        }
        await new FileStore('user').mutate('user', retire(userLast))
        await new FileStore('group').mutate('group', retire(groupLast))

        await new PermissionRepoFile().migrate()

        assert.equal((await heldBy()).group, 10)
        const uid = await new UserRepoFile().create({
          gid: 1,
          username: 'c',
          inherit_group_permissions: false,
        })
        assert.equal((await new PermissionRepoFile().get({ uid })).id, 11)
      })
    }

    it(`counts ${type} owner rows from before last_id existed`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        users: [
          { id: 2, gid: 1, username: 'a' },
          { id: 9, gid: 1, username: 'b' },
        ],
        groups: [{ id: 12, name: 'c' }],
      })
      const permissions = new PermissionRepoFile()

      await permissions.migrate()
      assert.equal(await permissions.create({ uid: 2, name: 'next' }), 13)
    })

    it(`clears the user a ${type} group permission named when it migrates`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        groups: [{ id: 4, name: 'b', permissions: { id: 4, name: 'group', user: { id: 4, write: true } } }],
      })
      await new PermissionRepoFile().migrate()

      const [group] = await new FileStore('group').load('group')
      assert.deepEqual({ ...group.permissions.user }, { write: true })
    })

    it(`writes nothing when ${type} permission ids are already in order`, async (t) => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        users: [{ id: 1, gid: 1, username: 'a', permissions: { id: 2, name: 'user' } }],
        groups: [{ id: 1, name: 'b', permissions: { id: 1, name: 'group' } }],
      })
      const permissions = new PermissionRepoFile()
      await permissions.migrate()

      const write = t.mock.method(FileStore.prototype, '_write')
      await permissions.migrate()
      assert.equal(write.mock.callCount(), 0)
    })

    it(`stores a ${type} group permission whose user id is null`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['user', 'permission']) fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      await seed(new FileStore('group'), 'group', [{ id: 3, name: 'three' }])
      const permissions = new PermissionRepoFile()

      const id = await permissions.create({ user: { id: null }, group: { id: 3 }, name: 'grp' })
      assert.ok(Number.isInteger(id))
      assert.equal((await permissions.get({ gid: 3 })).name, 'grp')
      assert.equal((await permissions.get({ id })).name, 'grp')
      await assert.rejects(permissions.create({ id: 900, name: 'no target' }), /needs a user or group/)
    })

    it(`gives every ${type} permission create an id of its own`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await seedAll({
        users: [{ id: 1, gid: 1, username: 'a', permissions: { id: 3, name: 'user' } }],
        groups: [{ id: 3, name: 'b' }],
      })
      const permissions = new PermissionRepoFile()

      const ids = [
        await permissions.create({ gid: 3, name: 'group' }),
        await permissions.create({ gid: 9, name: 'no group' }),
        await permissions.create({ uid: 3, name: 'no user' }),
      ]
      assert.deepEqual(ids, [4, 5, 6])
    })

    it(`never reissues a ${type} permission id given explicitly`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['group', 'permission'])
        fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      await seed(new FileStore('user'), 'user', [{ id: 1, gid: 1, username: 'one' }])
      const permissions = new PermissionRepoFile()

      assert.equal(await permissions.create({ id: 50, uid: 1, name: 'explicit' }), 50)
      assert.ok(await permissions.destroy({ id: 50 }))
      assert.equal(await permissions.create({ uid: 1, name: 'next' }), 51)
    })

    it(`tracks higher inline ${type} permission ids during an explicit create`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['group', 'permission']) {
        fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      }
      await seed(new FileStore('user'), 'user', [
        { id: 1, gid: 1, username: 'one', permissions: { id: 2, name: 'existing' } },
        { id: 2, gid: 1, username: 'two' },
        { id: 3, gid: 1, username: 'three' },
      ])
      const permissions = new PermissionRepoFile()

      assert.equal(await permissions.create({ id: 1, uid: 2, name: 'explicit' }), 1)
      assert.ok(await permissions.destroy({ id: 2 }))
      assert.equal(await permissions.create({ uid: 3, name: 'next' }), 3)
    })

    it(`filters a revoked ${type} group permission read by id`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['user', 'permission']) {
        fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      }
      await seed(new FileStore('group'), 'group', [
        { id: 7, name: 'seven', permissions: { id: 7, name: 'revoked', deleted: true } },
      ])
      const permissions = new PermissionRepoFile()

      assert.equal(await permissions.get({ id: 7 }), undefined)
      assert.equal((await permissions.get({ id: 7, deleted: 1 })).name, 'revoked')
    })

    it(`gives one of two ${type} permission creates for one explicit id a conflict`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['group', 'permission'])
        fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      await seed(new FileStore('user'), 'user', [
        { id: 1, gid: 1, username: 'one' },
        { id: 2, gid: 1, username: 'two' },
      ])
      const permissions = new PermissionRepoFile()

      const results = await Promise.allSettled([
        permissions.create({ id: 77, uid: 1, name: 'first' }),
        permissions.create({ id: 77, uid: 2, name: 'second' }),
      ])
      assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
      assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'STORE_CONFLICT')
    })

    it(`reaches a ${type} standalone permission by id`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      for (const name of ['user', 'group']) fs.rmSync(path.join(tmp, `${name}.${type}`), { force: true })
      await seed(new FileStore('permission'), 'permission', [{ id: 8, name: 'standalone' }])
      const permissions = new PermissionRepoFile()

      assert.ok(await permissions.put({ id: 8, name: 'changed' }))
      assert.equal((await permissions.get({ id: 8 })).name, 'changed')
    })

    it(`does not reuse a ${type} id destroyed before last_id was recorded`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `group.${type}`), { force: true })
      await seed(new FileStore('group'), 'group', [
        { id: 19, name: 'nineteen.example' },
        { id: 20, name: 'twenty.example' },
      ])
      const groups = new GroupRepoFile()
      await groups.destroy({ id: 20 })
      assert.equal(await groups.create({ name: 'next.example' }), 21)
    })

    it(`reads a ${type} group stored without a parent as top level`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `group.${type}`), { force: true })
      await seed(new FileStore('group'), 'group', [
        { id: 7, name: 'parentless.example' },
        { id: 8, parent_gid: 7, name: 'child.example' },
      ])
      const groups = new GroupRepoFile()
      assert.equal((await groups.get({ id: 7 }))[0].parent_gid, 0)
      assert.equal((await groups.get({ parent_gid: 0 }))[0].parent_gid, 0)
      assert.deepEqual(await groups.subgroupGids(0), [0, 7, 8])
    })

    it(`creates a ${type} group beside a nameless one`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `group.${type}`), { force: true })
      await seed(new FileStore('group'), 'group', [{ id: 7, parent_gid: 0 }])
      assert.equal(await new GroupRepoFile().create({ name: 'named.example' }), 8)
    })

    it(`refuses a ${type} permission with no user or group`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      await assert.rejects(new PermissionRepoFile().create({ name: 'no target' }), /needs a user or group/)
    })

    it(`does not write ${type} when a change finds nothing`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      fs.rmSync(path.join(tmp, `zone.${type}`), { force: true })
      assert.equal(await new FileStore('zone').mutate('zone', () => false), false)
      assert.equal(await new FileStore('zone').mutate('zone', (rows, data, keep) => keep(3)), 3)
      assert.equal(fs.existsSync(path.join(tmp, `zone.${type}`)), false)
    })

    it(`keeps ${type} users created while a login upgrades its password hash`, async (t) => {
      process.env.NICTOOL_DATA_STORE = type
      await seed(new FileStore('group'), 'group', [{ id: 1, name: 'NicTool' }])
      await seed(new FileStore('user'), 'user', [{ id: 1, gid: 1, username: 'legacy', password: 'plain' }])
      const users = new UserRepoFile()
      const forStorage = Credentials.forStorage.bind(Credentials)
      const created = []
      t.mock.method(Credentials, 'forStorage', async (pass) => {
        for (let index = 0; index < 5; index++) {
          created.push(
            await users.create({ gid: 1, username: `racer-${index}`, email: `racer-${index}@example.com` }),
          )
        }
        return forStorage(pass)
      })

      const login = await users.authenticate({ username: 'legacy', password: 'plain' })

      assert.equal(login.user.id, 1)
      const stored = await new FileStore('user').load('user')
      assert.deepEqual(
        stored.map((user) => user.id).sort((a, b) => a - b),
        [1, ...created].sort((a, b) => a - b),
      )
      assert.ok(stored.find((user) => user.id === 1).pass_salt, 'the hash was upgraded')
    })

    it(`logs a ${type} user with a NicTool 2 SHA-1 hash in as user@group`, async () => {
      process.env.NICTOOL_DATA_STORE = type
      // NicTool 2 keys the HMAC on the username without its @group
      const password = crypto.createHmac('sha1', 'legacy').update('Old-Pass').digest('hex')
      await seed(new FileStore('group'), 'group', [{ id: 1, name: 'Ops' }])
      await seed(new FileStore('user'), 'user', [{ id: 1, gid: 1, username: 'Legacy', password }])

      const login = await new UserRepoFile().authenticate({ username: 'Legacy@Ops', password: 'Old-Pass' })
      assert.equal(login?.user.id, 1)
    })
  }
})
