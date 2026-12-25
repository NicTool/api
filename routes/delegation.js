import validate from '@nictool/validate'

import { AccessError, accessFor, findRow } from '../lib/access.js'
import Delegation from '../lib/delegation/index.js'
import { PERM_FIELDS } from '../lib/delegation/store/base.js'
import Group from '../lib/group/index.js'
import Log from '../lib/log/index.js'
import User from '../lib/user/index.js'
import { StoreInvalidError } from '../lib/store/error.js'
import { meta } from '../lib/util.js'

const notKept = (h) =>
  h.response({ delegation: [], meta: { api: meta.api, msg: 'delegation is kept only on MySQL' } }).code(501)

const notFound = (h) =>
  h.response({ delegation: [], meta: { api: meta.api, msg: `I couldn't find that delegation` } }).code(404)

const keyOf = ({ gid, oid, type }) => ({ gid, oid, type })

const permsIn = (args) => Object.fromEntries(PERM_FIELDS.map((field) => [field, args[field]]))

// NicTool 2 refuses to change delegations of deleted objects or to deleted groups
async function requireLive({ gid }, { zone, record }, verb) {
  const group = await findRow(Group, gid)
  if (group?.deleted) throw new StoreInvalidError(`can't ${verb} a delegation to a deleted group`)
  if ((record ?? zone).deleted) throw new StoreInvalidError(`can't ${verb} a delegation of a deleted object`)
}

/**
 * The delegations passed on from this one: of the same object, to groups below
 * its group. One the object's owner made directly is left alone; a delegator
 * since removed or moved counts as having passed it on.
 */
const passedOn = (key, ownerGid) => async () => {
  const below = await Group.subgroupGids(key.gid)
  const onward = []
  for (const row of await Delegation.get({ oid: key.oid, type: key.type })) {
    if (row.gid === key.gid || !below.includes(row.gid)) continue
    const by = await findRow(User, row.delegated_by_id)
    const byOwner = by && !by.deleted && (await Group.subgroupGids(by.gid)).includes(ownerGid)
    if (!byOwner) onward.push(row)
  }
  return onward
}

const logChange = (access, change, object) =>
  Log.delegation(access.uid, {
    ...change,
    username: access.username,
    zone: object.zone,
    record: object.record,
  })

function DelegationRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/delegation',
      options: {
        validate: { query: validate.delegation.GET_req },
        response: { schema: validate.delegation.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        if (!Delegation.kept) return notKept(h)
        const access = await accessFor(request)
        const { gid, oid, type } = request.query
        const args = { gid, oid, type }

        let ownsObject = false
        if (oid !== undefined) {
          if (type === undefined) throw new StoreInvalidError('a delegation lookup by oid needs its type')
          ownsObject = Boolean((await access.requireDelegable(type, oid)).grant.own)
        } else {
          args.gid = gid ?? access.gid
          access.requireGroup(args.gid)
        }
        // only the owner sees where else its object was delegated
        const delegation = (await Delegation.get(args)).filter((row) => ownsObject || access.covers(row.gid))

        return h
          .response({
            delegation,
            meta: { api: meta.api, msg: `here are the delegations` },
          })
          .code(200)
      },
    },
    {
      method: 'POST',
      path: '/delegation',
      options: {
        validate: { payload: validate.delegation.POST },
        response: { schema: validate.delegation.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        if (!Delegation.kept) return notKept(h)
        const access = await accessFor(request)
        const key = keyOf(request.payload)

        if (key.gid === access.gid) throw new StoreInvalidError("you can't delegate to your own group")
        access.requireGroup(key.gid)
        const object = await access.requireDelegable(key.type, key.oid)
        access.requireDelegate(key.type, object.grant)
        await requireLive(key, object, 'make')

        const perms = access.grantable(key.type, object.grant, permsIn(request.payload))
        await Delegation.create(
          { ...key, ...perms, delegated_by_id: access.uid, delegated_by_name: access.username },
          { from: object.grant.own ? undefined : access.gid },
        )
        const delegation = await Delegation.get(key)
        await logChange(access, { delegation: delegation[0] }, object)

        return h
          .response({ delegation, meta: { api: meta.api, msg: `I delegated that ${key.type}` } })
          .code(201)
      },
    },
    {
      method: 'PUT',
      path: '/delegation',
      options: {
        validate: { payload: validate.delegation.PUT },
        response: { schema: validate.delegation.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        if (!Delegation.kept) return notKept(h)
        const access = await accessFor(request)
        const key = keyOf(request.payload)

        access.requireGroup(key.gid)
        const object = await access.requireDelegable(key.type, key.oid)
        if (!object.grant.own) throw new AccessError(403, 'only the owner can change a delegation')
        access.requireDelegate(key.type, object.grant)
        const [previous] = await Delegation.get(key)
        if (!previous) return notFound(h)
        await requireLive(key, object, 'change')

        const perms = access.grantable(key.type, object.grant, permsIn(request.payload))
        // what was passed on keeps no more than it came from
        const lowered = await Delegation.put(key, perms, passedOn(key, object.zone.gid))
        const delegation = await Delegation.get(key)
        await logChange(access, { delegation: delegation[0], previous }, object)
        for (const onward of lowered) {
          const [now] = await Delegation.get(keyOf(onward))
          await logChange(access, { delegation: now, previous: onward }, object)
        }

        return h.response({ delegation, meta: { api: meta.api, msg: `I changed that delegation` } }).code(200)
      },
    },
    {
      method: 'DELETE',
      path: '/delegation',
      options: {
        validate: { query: validate.delegation.DELETE },
        response: { schema: validate.delegation.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        if (!Delegation.kept) return notKept(h)
        const access = await accessFor(request)
        const key = keyOf(request.query)

        access.requireGroup(key.gid)
        const object = await access.requireDelegable(key.type, key.oid)
        // NicTool 2 lets a group a delegation reaches give it back with perm_delete
        if (object.grant.own) access.requireDelegate(key.type, object.grant)
        else {
          access.require(key.type === 'ZONE' ? 'zone' : 'zonerecord', 'delegate')
          if (!object.grant.delegation?.perm_delete || object.grant.viaZone) {
            throw new AccessError(403, "the delegation doesn't allow removing it")
          }
        }
        const [previous] = await Delegation.get(key)
        if (!previous) return notFound(h)
        await requireLive(key, object, 'remove')

        const onward = await Delegation.delete(key, passedOn(key, object.zone.gid))
        for (const removed of [previous, ...onward]) {
          await logChange(access, { delegation: removed, removed: true }, object)
        }

        return h
          .response({ delegation: [], meta: { api: meta.api, msg: `I removed that delegation` } })
          .code(200)
      },
    },
  ])
}

export default DelegationRoutes

export { DelegationRoutes }
