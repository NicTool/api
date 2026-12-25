import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { init } from './index.js'
import { storeType } from '../lib/config.js'
import Delegation from '../lib/delegation/index.js'
import Group from '../lib/group/index.js'
import Mysql from '../lib/mysql.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import ZoneRecord from '../lib/zone_record/index.js'

import groupCase from './test/group.json' with { type: 'json' }
import userCase from './test/user.json' with { type: 'json' }
import zoneCase from './test/zone.json' with { type: 'json' }

// owns: the zone's group; to and sibling: subgroups it delegates to; onward: below to
const groups = { owns: 5140, to: 5141, onward: 5142, deleted: 5143, sibling: 5145 }
const users = { owner: 5140, delegate: 5141, limited: 5144 }
const zones = { live: 5140, deleted: 5141 }
const recordId = 5140

const groupName = (gid) => `g${gid}.route-delegation.example.com`
const zoneName = (zid) => `z${zid}.route-delegation.example.com`

let server
const headers = {}

async function cleanup() {
  if (storeType() !== 'mysql') return
  const gids = Object.values(groups)
  await Mysql.execute(`DELETE FROM nt_delegate WHERE nt_group_id IN (${gids.join(',')})`)
  await Mysql.execute(`DELETE FROM nt_delegate_log WHERE nt_group_id IN (${gids.join(',')})`)
  for (const zid of Object.values(zones)) {
    await ZoneRecord.destroy({ zid })
    await Zone.destroy({ id: zid })
  }
  for (const uid of Object.values(users)) await User.destroy({ id: uid })
  for (const gid of [groups.onward, groups.to, groups.deleted, groups.sibling, groups.owns])
    await Group.destroy({ id: gid })
}

const as = (who, method, url, payload) => server.inject({ method, url, headers: headers[who], payload })
const zoneDelegation = (gid, perms = {}) => ({ gid, oid: zones.live, type: 'ZONE', ...perms })
const everything = {
  perm_write: true,
  perm_delete: true,
  perm_delegate: true,
  zone_perm_add_records: true,
  zone_perm_delete_records: true,
}
// a POST grants only the permissions it names
const asking = (payload) => ({ ...everything, ...payload })
const query = ({ gid, oid, type }) => `/delegation?gid=${gid}&oid=${oid}&type=${type}`

const globalLog = (gid) =>
  Mysql.execute(
    `SELECT action, object, title, description, target, target_id, target_name FROM nt_user_global_log
      WHERE target = 'group' AND target_id = ? ORDER BY nt_user_global_log_id`,
    [gid],
  )

describe(
  'managing delegations',
  { skip: storeType() !== 'mysql' && 'delegation is kept only on MySQL' },
  () => {
    before(async () => {
      await cleanup()
      await Group.create({ ...groupCase, id: groups.owns, parent_gid: 0, name: groupName(groups.owns) })
      for (const [gid, parent] of [
        [groups.to, groups.owns],
        [groups.onward, groups.to],
        [groups.deleted, groups.owns],
        [groups.sibling, groups.owns],
      ]) {
        await Group.create({ ...groupCase, id: gid, parent_gid: parent, name: groupName(gid) })
      }
      await Group.delete({ id: groups.deleted })

      const user = (id, gid, perms) => ({
        ...userCase,
        id,
        gid,
        email: `route-delegation-${id}@example.com`,
        username: `route-delegation-${id}`,
        inherit_group_permissions: false,
        ...perms,
      })
      const every = { zone_write: true, zone_delegate: true, zonerecord_create: true, zonerecord_write: true }
      await User.create(user(users.owner, groups.owns, { ...every, zonerecord_delegate: true }))
      await User.create(user(users.limited, groups.owns, { zone_write: true }))
      await User.create(user(users.delegate, groups.to, { ...every, zonerecord_delete: true }))

      await Zone.create({ ...zoneCase, id: zones.live, gid: groups.owns, zone: zoneName(zones.live) })
      await Zone.create({ ...zoneCase, id: zones.deleted, gid: groups.owns, zone: zoneName(zones.deleted) })
      await Zone.delete({ id: zones.deleted })
      await ZoneRecord.create({
        id: recordId,
        zid: zones.live,
        owner: `www.${zoneName(zones.live)}.`,
        ttl: 300,
        type: 'A',
        address: '192.0.2.1',
      })

      server = await init()
      for (const [who, uid] of Object.entries(users)) {
        const gid = (await User.get({ id: uid }))[0].gid
        const res = await server.inject({
          method: 'POST',
          url: '/session',
          payload: { username: `route-delegation-${uid}@${groupName(gid)}`, password: userCase.password },
        })
        headers[who] = { Authorization: `Bearer ${res.result.session.token}` }
      }
    })

    after(async () => {
      await cleanup()
      if (server) await server.stop()
      else await Mysql.disconnect()
    })

    it('refuses what NicTool 2 refuses', async () => {
      const post = (payload, who = 'owner') => as(who, 'POST', '/delegation', asking(payload))
      assert.equal((await post(zoneDelegation(groups.owns))).statusCode, 400)
      assert.equal((await post(zoneDelegation(groups.deleted))).statusCode, 400)
      assert.equal((await post({ ...zoneDelegation(groups.to), oid: zones.deleted })).statusCode, 400)
      assert.equal((await post({ ...zoneDelegation(groups.to), type: 'NAMESERVER' })).statusCode, 400)
      assert.equal((await post(zoneDelegation(9999))).statusCode, 404)
      assert.equal((await post(zoneDelegation(groups.to), 'limited')).statusCode, 403)
      assert.equal((await post(zoneDelegation(groups.onward), 'delegate')).statusCode, 404)
    })

    it("delegates a zone with what the owner's permissions allow, and logs it", async () => {
      const res = await as('owner', 'POST', '/delegation', asking(zoneDelegation(groups.to)))
      assert.equal(res.statusCode, 201)
      const [delegation] = res.result.delegation
      assert.equal(delegation.group_name, groupName(groups.to))
      assert.equal(delegation.delegated_by_id, users.owner)
      assert.equal(delegation.perm_write, true)
      assert.equal(delegation.zone_perm_add_records, true)
      assert.equal(delegation.zone_perm_delete_records, false, 'the owner may not delete records')

      assert.equal(
        (await as('owner', 'POST', '/delegation', asking(zoneDelegation(groups.to)))).statusCode,
        409,
      )

      const [row] = await Mysql.execute('SELECT * FROM nt_delegate_log WHERE nt_group_id = ?', [groups.to])
      assert.equal(row.action, 'delegated')
      assert.equal(row.nt_user_name, `route-delegation-${users.owner}`)
      assert.equal(row.zone_perm_delete_records, 0)
      assert.deepEqual(await globalLog(groups.to), [
        {
          action: 'delegated',
          object: 'zone',
          title: zoneName(zones.live),
          description: 'initial delegation',
          target: 'group',
          target_id: groups.to,
          target_name: groupName(groups.to),
        },
      ])
    })

    it('lists delegations of an object, and to a group', async () => {
      const byObject = await as('owner', 'GET', `/delegation?type=ZONE&oid=${zones.live}`)
      assert.deepEqual(
        byObject.result.delegation.map((d) => d.gid),
        [groups.to],
      )
      const received = await as('delegate', 'GET', '/delegation')
      assert.deepEqual(
        received.result.delegation.map((d) => d.oid),
        [zones.live],
      )
      assert.equal((await as('delegate', 'GET', `/delegation?gid=${groups.owns}`)).statusCode, 404)
      assert.equal((await as('delegate', 'GET', `/delegation?oid=${zones.live}`)).statusCode, 400)
    })

    it('lets only the owner change a delegation, and logs the change', async () => {
      const change = zoneDelegation(groups.to, { perm_write: false })
      assert.equal((await as('delegate', 'PUT', '/delegation', change)).statusCode, 403)
      const res = await as('owner', 'PUT', '/delegation', change)
      assert.equal(res.statusCode, 200)
      assert.equal(res.result.delegation[0].perm_write, false)
      const granting = zoneDelegation(groups.to, { zone_perm_delete_records: true })
      assert.equal(
        (await as('owner', 'PUT', '/delegation', granting)).result.delegation[0].zone_perm_delete_records,
        false,
      )

      const modified = (await globalLog(groups.to)).filter((entry) => entry.action === 'modified delegation')
      assert.deepEqual(
        modified.map((entry) => entry.description),
        ["changed perm_write from '1' to '0'"],
      )
      const missing = zoneDelegation(groups.onward, { perm_write: false })
      assert.equal((await as('owner', 'PUT', '/delegation', missing)).statusCode, 404)
    })

    it('passes a delegation on with no more than it holds', async () => {
      const res = await as('delegate', 'POST', '/delegation', asking(zoneDelegation(groups.onward)))
      assert.equal(res.statusCode, 201)
      const [onward] = res.result.delegation
      assert.equal(onward.perm_write, false, 'the delegation it came from was made read-only')
      assert.equal(onward.zone_perm_delete_records, false)
      assert.equal(onward.zone_perm_add_records, true)
    })

    const delegatedTo = async (who) =>
      (await as(who, 'GET', `/delegation?type=ZONE&oid=${zones.live}`)).result.delegation

    it('shows others only the delegations to their own groups', async () => {
      assert.equal(
        (await as('owner', 'POST', '/delegation', asking(zoneDelegation(groups.sibling)))).statusCode,
        201,
      )
      assert.deepEqual(
        (await delegatedTo('owner')).map((d) => d.gid),
        [groups.to, groups.onward, groups.sibling],
      )
      assert.deepEqual(
        (await delegatedTo('delegate')).map((d) => d.gid),
        [groups.to, groups.onward],
      )
    })

    it('lowers what was passed on when its source is lowered', async () => {
      const lower = zoneDelegation(groups.to, { zone_perm_add_records: false })
      assert.equal((await as('owner', 'PUT', '/delegation', lower)).statusCode, 200)
      const byGroup = Object.fromEntries((await delegatedTo('owner')).map((d) => [d.gid, d]))
      assert.equal(byGroup[groups.onward].zone_perm_add_records, false)
      assert.equal(byGroup[groups.sibling].zone_perm_add_records, true, 'the owner made that one')
      const logged = (await globalLog(groups.onward)).at(-1)
      assert.equal(logged.description, "changed zone_perm_add_records from '1' to '0'")
    })

    it('removes a delegation, and what was passed on from it, by its owner or a group it reaches with perm_delete', async () => {
      // a delegator who can't be found any more counts as having passed it on
      await Mysql.execute('UPDATE nt_delegate SET delegated_by_id = 0 WHERE nt_group_id = ?', [groups.onward])
      assert.equal((await as('delegate', 'DELETE', query(zoneDelegation(groups.to)))).statusCode, 200)
      assert.deepEqual(
        (await delegatedTo('owner')).map((d) => d.gid),
        [groups.sibling],
      )
      assert.equal((await globalLog(groups.onward)).at(-1).action, 'removed delegation')
      assert.equal((await as('owner', 'DELETE', query(zoneDelegation(groups.sibling)))).statusCode, 200)
      assert.equal((await as('owner', 'DELETE', query(zoneDelegation(groups.to)))).statusCode, 404)

      const removed = (await globalLog(groups.to)).at(-1)
      assert.equal(removed.action, 'removed delegation')
      assert.equal(removed.description, 'removed delegation')
    })

    it('refuses to pass on a delegation removed since it was checked', async () => {
      const onward = {
        ...zoneDelegation(groups.onward),
        delegated_by_id: users.delegate,
        delegated_by_name: 'd',
      }
      await assert.rejects(Delegation.create(onward, { from: groups.to }), { code: 'STORE_CONFLICT' })
      assert.deepEqual(await Delegation.get(zoneDelegation(groups.onward)), [])
    })

    it('delegates a record without the zone permissions', async () => {
      const payload = { gid: groups.to, oid: recordId, type: 'ZONERECORD' }
      const res = await as('owner', 'POST', '/delegation', asking(payload))
      assert.equal(res.statusCode, 201)
      const [delegation] = res.result.delegation
      assert.equal(delegation.perm_write, true)
      assert.equal(delegation.zone_perm_add_records, false)

      const logged = (await globalLog(groups.to)).at(-1)
      assert.equal(logged.object, 'zone_record')
      assert.equal(logged.title, `www.${zoneName(zones.live)}.`)
    })
  },
)

describe(
  'delegations on a file store',
  { skip: storeType() === 'mysql' && 'MySQL keeps delegations' },
  () => {
    before(async () => {
      server = await init()
    })

    after(async () => {
      await server.stop()
    })

    it('are not kept', async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/session',
        payload: { username: `${userCase.username}@${groupCase.name}`, password: userCase.password },
      })
      const auth = { Authorization: `Bearer ${res.result.session.token}` }
      const get = await server.inject({ method: 'GET', url: '/delegation', headers: auth })
      assert.equal(get.statusCode, 501)
    })
  },
)
