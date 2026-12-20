import assert from 'node:assert/strict'
import { describe, it, before, after } from 'node:test'

import Group from '../index.js'

import groupJson from './group.json' with { type: 'json' }

const parent = { ...groupJson, id: 9020, name: 'grouptest-mysql.example.com' }
const ids = [9021, 9022, 9023, 9024]
const racer = (id) => ({ ...groupJson, id, parent_gid: parent.id, name: 'racer.example.com' })
const settled = (results) => results.filter((r) => r.status === 'fulfilled').length

const shared = { ...groupJson, id: 9025, parent_gid: parent.id, name: 'shared.example.com' }
const twin = { ...shared, id: 9026, parent_gid: 0 }
const late = { ...groupJson, id: 9030, parent_gid: parent.id, name: 'late-parent.example.com' }
const orphan = { ...groupJson, id: 9029, parent_gid: late.id, name: 'orphan.example.com' }
const selfish = { ...groupJson, id: 9031, parent_gid: 9031, name: 'selfish.example.com' }

async function cleanup() {
  await Group.mysql.execute('DELETE FROM nt_user WHERE nt_user_id IN (9027, 9028)')
  for (const id of [shared.id, twin.id, ...ids, orphan.id, late.id, selfish.id, parent.id])
    await Group.destroy({ id })
}

before(async () => {
  await cleanup()
  await Group.create(parent)
})

after(async () => {
  await cleanup()
  Group.disconnect()
})

describe('mysql group name races', () => {
  it('lets one of several concurrent creates of a name win', async () => {
    const results = await Promise.allSettled(ids.map((id) => Group.create(racer(id))))
    assert.equal(settled(results), 1)
    for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'STORE_CONFLICT')
    assert.equal((await Group.get({ parent_gid: parent.id, name: 'racer.example.com' })).length, 1)
    for (const id of ids) await Group.destroy({ id })
  })

  it('lets a create or a rename onto the same name win, not both', async () => {
    assert.ok(await Group.create({ ...racer(ids[0]), name: 'renamer.example.com' }))
    const results = await Promise.allSettled([
      Group.create(racer(ids[1])),
      Group.put({ id: ids[0], name: 'racer.example.com' }),
    ])
    assert.equal(settled(results), 1)
    for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'STORE_CONFLICT')
    assert.equal((await Group.get({ parent_gid: parent.id, name: 'racer.example.com' })).length, 1)
  })
})

describe('mysql group moves', () => {
  it('leave the logins of an upgraded db alone', async () => {
    for (const g of [shared, twin]) await Group.create(g)
    // two live groups of one name sharing a login, as a v2 db can hold
    for (const [id, gid] of [
      [9027, shared.id],
      [9028, twin.id],
    ]) {
      await Group.mysql.execute(
        'INSERT INTO nt_user (nt_user_id, nt_group_id, username, password, email) VALUES (?, ?, ?, ?, ?)',
        [id, gid, 'amy', 'x', `amy${id}@example.com`],
      )
    }
    assert.ok(await Group.put({ id: shared.id, parent_gid: twin.id }))
    await assert.rejects(Group.put({ id: shared.id, name: 'shared.example.com', parent_gid: parent.id }), {
      message: 'username amy@shared.example.com is not unique',
    })
  })
})

describe('mysql subgroup links', () => {
  // parent ─ 9032 ─ 9033, and parent ─ 9034
  const [mover, child, dest, newborn] = [9032, 9033, 9034, 9035]
  const named = (id, parent_gid) => ({ id, parent_gid, name: `link${id}.example.com` })
  const destroy = async () => {
    for (const id of [newborn, child, mover, dest]) await Group.destroy({ id })
  }
  const above = async (id) => {
    const rows = await Group.mysql.execute(
      'SELECT nt_group_id AS gid, `rank` FROM nt_group_subgroups WHERE nt_subgroup_id = ? ORDER BY `rank` DESC',
      [id],
    )
    return rows.map((r) => [r.gid, r.rank])
  }

  before(async () => {
    await destroy()
    for (const g of [named(mover, parent.id), named(child, mover), named(dest, parent.id)]) {
      await Group.create(g)
    }
  })
  after(destroy)

  it('are ranked after a move as a create ranks them', async () => {
    await Group.put({ id: mover, parent_gid: dest })
    assert.deepEqual(await above(child), [
      [mover, 1000],
      [dest, 999],
      [parent.id, 998],
    ])
    assert.deepEqual(await above(mover), [
      [dest, 1000],
      [parent.id, 999],
    ])
  })

  it('include a subgroup created during the move', async () => {
    const results = await Promise.allSettled([
      Group.put({ id: mover, parent_gid: parent.id }),
      Group.create(named(newborn, child)),
    ])
    assert.deepEqual(
      results.map((r) => r.status),
      ['fulfilled', 'fulfilled'],
    )
    assert.deepEqual(
      (await above(newborn)).map(([gid]) => gid),
      [child, mover, parent.id],
    )
  })

  it('stay put when the move is refused', async () => {
    const links = await above(mover)
    await assert.rejects(Group.put({ id: mover, parent_gid: child }), { code: 'STORE_INVALID' })
    assert.deepEqual(await above(mover), links)
  })
})

describe('mysql group create', () => {
  it('keeps nothing when the parent is missing', async () => {
    await assert.rejects(Group.create(orphan), {
      code: 'STORE_INVALID',
      message: `group ${late.id} does not exist`,
    })
    assert.deepEqual(await Group.get({ id: orphan.id, deleted: undefined }), [])
    await Group.create(late)
    assert.equal(await Group.create(orphan), orphan.id)
    const links = await Group.mysql.execute(
      'SELECT nt_group_id AS gid FROM nt_group_subgroups WHERE nt_subgroup_id = ? ORDER BY `rank`',
      [orphan.id],
    )
    assert.deepEqual(
      links.map((l) => l.gid),
      [parent.id, late.id],
    )
  })

  it('refuses a group as its own parent', async () => {
    await assert.rejects(Group.create(selfish), { code: 'STORE_INVALID' })
    assert.deepEqual(await Group.get({ id: selfish.id, deleted: undefined }), [])
  })
})
