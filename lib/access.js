import Delegation from './delegation/index.js'
import Group from './group/index.js'
import Nameserver from './nameserver/index.js'
import Permission from './permission/index.js'
import { holds, permFields, takePermFields, withPermFields } from './permission/fields.js'
import { StoreInvalidError } from './store/error.js'
import User from './user/index.js'
import Zone from './zone/index.js'
import ZoneRecord from './zone_record/index.js'
import { inherits, missingGroup } from './user/store/base.js'
import { deadNameservers, sortNameservers } from './zone/store/base.js'

export class AccessError extends Error {
  constructor(statusCode, message) {
    super(message)
    this.name = 'AccessError'
    this.code = 'ACCESS_REFUSED'
    this.refusal = statusCode
  }
}

const forbidden = (message) => new AccessError(403, message)
const notFound = (type, id) => new AccessError(404, `${type} ${id} not found`)

/** The row with this id, live or deleted. */
export async function findRow(repo, id) {
  // some stores drop a falsy id from the query and return every row
  for (const deleted of [false, true]) {
    const row = (await repo.get({ id, deleted })).find((r) => r.id === id)
    if (row) return { ...row, deleted }
  }
}

// these can hold keys and database logins
const secretNameserverFields = ['transport', 'publisher']
const usableNameserverFields = [
  'id',
  'gid',
  'name',
  'ttl',
  'description',
  'address',
  'address6',
  'type',
  'deleted',
]

const ownPermissions = async (uid) => {
  const own = await Permission.get({ uid })
  return own?.inherit === false ? own : undefined
}

const groupPermissions = (gid) => Permission.get({ gid })

/**
 * What the logged-in user may reach and change: NicTool 2's rules, where
 * is_admin grants nothing. Read from the store on each request, as the token
 * holds what was true at login.
 */
export async function accessFor(request) {
  const { id } = request.auth.credentials.user
  const user = await findRow(User, id)
  const group = user && (await findRow(Group, user.gid))
  if (!group || user.deleted || group.deleted) throw new AccessError(401, 'this account has been deleted')
  const [permissions, gids] = await Promise.all([Permission.getEffective(id), Group.subgroupGids(user.gid)])
  return new Access(user, permissions, gids)
}

class Access {
  constructor(user, permissions, gids) {
    this.uid = user.id
    this.username = user.username
    this.gid = user.gid
    this.permissions = permissions
    this.gids = gids
    this.usable = (permissions?.nameserver?.usable ?? []).map(Number)
  }

  covers(gid) {
    return this.gids.includes(gid)
  }

  async gidsWithin(gid, includeSubgroups) {
    if (gid === undefined) return this.gids
    if (!this.covers(gid)) return []
    if (!includeSubgroups) return [gid]
    return (await Group.subgroupGids(gid)).filter((id) => this.covers(id))
  }

  canReadNameserver(ns) {
    return this.covers(ns.gid) || this.usable.includes(ns.id)
  }

  visibleNameservers(nameservers) {
    return nameservers
      .filter((ns) => this.canReadNameserver(ns))
      .map((ns) => {
        const visible = !this.covers(ns.gid)
          ? (key) => usableNameserverFields.includes(key)
          : (key) => holds(this.permissions, 'nameserver_write') || !secretNameserverFields.includes(key)
        return Object.fromEntries(Object.entries(ns).filter(([key]) => visible(key)))
      })
  }

  require(type, action) {
    const field = `${type}_${action}`
    if (!holds(this.permissions, field)) throw forbidden(`you don't have the ${field} permission`)
  }

  requireGroup(gid) {
    if (!this.covers(gid)) throw notFound('group', gid)
  }

  requireCreate(type, gid) {
    this.requireGroup(gid)
    this.require(type, 'create')
  }

  async requireRow(repo, type, id) {
    const row = await findRow(repo, id)
    if (!row || !this.covers(type === 'group' ? row.id : row.gid)) throw notFound(type, id)
    return row
  }

  requireChange(type, row, { deleted, ...changes }) {
    const deletes = deleted !== undefined && deleted !== row.deleted
    if (deletes) this.require(type, 'delete')
    if (!deletes || Object.keys(changes).length > 0) this.require(type, 'write')
    if (changes.gid !== undefined && changes.gid !== row.gid) this.requireGroup(changes.gid)
  }

  async requireNameservers(ids, assigned = []) {
    const kept = assigned.map(Number)
    const dead = []
    for (const id of sortNameservers(ids)) {
      if (kept.includes(id)) continue
      const ns = await findRow(Nameserver, id)
      if (ns && !this.canReadNameserver(ns)) {
        throw forbidden(`nameserver ${id} isn't available to you`)
      }
      if (!ns || ns.deleted) dead.push(id)
    }
    if (dead.length > 0) throw deadNameservers(dead)
  }

  /** Nobody can grant or remove a permission they don't hold. */
  requireGrant(before, after) {
    for (const field of permFields) {
      if (holds(before, field) !== holds(after, field) && !holds(this.permissions, field)) {
        throw forbidden(`you can't change ${field}, a permission you don't have`)
      }
    }
  }

  async requireNewGroup(args) {
    this.requireCreate('group', args.parent_gid ?? 0)
    this.requireGrant({}, withPermFields({}, takePermFields({ ...args })))
    await this.requireNameservers(args.usable_ns)
  }

  async requireGroupChange(id, changes) {
    const group = await this.requireRow(Group, 'group', id)
    if (id === this.gid) throw forbidden("you can't change your own group")
    this.requireChange('group', group, changes)
    if (changes.parent_gid !== undefined && changes.parent_gid !== group.parent_gid) {
      this.requireGroup(changes.parent_gid)
    }
    const held = await groupPermissions(id)
    this.requireGrant(held, withPermFields(held ?? {}, takePermFields({ ...changes })))
    await this.requireNameservers(changes.usable_ns, held?.nameserver?.usable)
    return group
  }

  async requireNewUser(args) {
    if (args.gid === undefined) throw missingGroup()
    this.requireCreate('user', args.gid)
    const fields = takePermFields({ ...args })
    const explicit = inherits(args, fields) === false
    this.requireGrant({}, explicit ? withPermFields({}, fields) : await groupPermissions(args.gid))
  }

  async requireUserChange(id, changes) {
    const user = await this.requireRow(User, 'user', id)
    const self = id === this.uid
    if (!self) {
      this.requireChange('user', user, changes)
    } else {
      if (changes.deleted) throw forbidden("you can't delete yourself")
      if (changes.gid !== undefined && changes.gid !== user.gid) throw forbidden("you can't move yourself")
      if (!holds(this.permissions, 'self_write')) throw forbidden("you don't have the self_write permission")
    }

    const own = await ownPermissions(id)
    const before = own ?? (await groupPermissions(user.gid))
    const fields = takePermFields({ ...changes })
    const inherit = inherits(changes, fields)
    let after
    if (inherit === false) after = withPermFields((await Permission.get({ uid: id })) ?? {}, fields)
    else if (own && inherit === undefined) after = own
    else after = await groupPermissions(changes.gid ?? user.gid)

    if (self) {
      const switched = inherit !== undefined && inherit !== (own === undefined)
      if (switched || permFields.some((field) => holds(before, field) !== holds(after, field))) {
        throw forbidden("you can't change your own permissions")
      }
    }
    this.requireGrant(before, after)
    return user
  }

  // NicTool 2 honors only what was delegated to the user's own group.
  async delegations() {
    this.delegated ??= Delegation.toGroup(this.gid)
    return this.delegated
  }

  /**
   * What a listing reaches beyond the user's groups: zones delegated whole, zones
   * with only some records delegated, and those records.
   */
  async delegatedScope() {
    const { zones, records } = await this.delegations()
    const wholeZones = [...zones.keys()]
    return {
      wholeZones,
      zones: [...new Set([...wholeZones, ...[...records.values()].map((r) => r.zid)])],
      records: [...records.keys()],
    }
  }

  /**
   * How the user reaches a zone: { own }, { delegation } with its permissions,
   * or { records } when only some of its records are delegated.
   */
  async zoneGrant(zone) {
    if (this.covers(zone.gid)) return { own: true }
    const { zones, records } = await this.delegations()
    if (zones.has(zone.id)) return { delegation: zones.get(zone.id) }
    if ([...records.values()].some((r) => r.zid === zone.id)) return { records: true }
  }

  /** How the user reaches a record: { own }, or { delegation } of the record or of its whole zone. */
  async recordGrant(record, zone) {
    if (zone && this.covers(zone.gid)) return { own: true }
    const { zones, records } = await this.delegations()
    if (records.has(record.id)) return { delegation: records.get(record.id) }
    if (zones.has(record.zid)) return { delegation: zones.get(record.zid), viaZone: true }
  }

  async requireZone(id) {
    const zone = await findRow(Zone, id)
    const grant = zone && (await this.zoneGrant(zone))
    if (!grant) throw notFound('zone', id)
    return { zone, grant }
  }

  // On a delegated object the user needs their own permission and the
  // delegation's. NicTool 2 checked only the delegation's, so a group's
  // delegations bypassed the limits set on its users.
  requireZoneChange(zone, grant, changes) {
    if (grant.own) return this.requireChange('zone', zone, changes)
    if (!grant.delegation) throw forbidden('only some records of this zone are delegated to you')
    const { deleted, gid, ...edits } = changes
    if (deleted !== undefined && deleted !== zone.deleted)
      throw forbidden("a delegated zone can't be deleted")
    if (gid !== undefined && gid !== zone.gid) throw forbidden("a delegated zone can't be moved")
    if (Object.keys(edits).length > 0) {
      this.require('zone', 'write')
      if (!grant.delegation.perm_write) throw forbidden("the zone's delegation doesn't allow edits")
    }
  }

  async requireRecordCreate(zid) {
    const { zone, grant } = await this.requireZone(zid)
    this.require('zonerecord', 'create')
    if (!grant.own && !grant.delegation?.zone_perm_add_records) {
      throw forbidden("the zone's delegation doesn't allow adding records")
    }
    return zone
  }

  /** The record, if the user reaches it, with the zone it belongs to. */
  async findRecord(record) {
    const zone = record && (await findRow(Zone, record.zid))
    const grant = record && (await this.recordGrant(record, zone))
    return grant && { record, zone, grant }
  }

  requireRecordChange(record, grant, { deleted, ...changes }) {
    if (grant.own) return this.requireChange('zonerecord', record, { deleted, ...changes })
    if (deleted !== undefined && deleted !== record.deleted) this.requireRecordDelete(grant)
    if (changes.zid !== undefined && changes.zid !== record.zid) {
      throw forbidden("a delegated record can't be moved to another zone")
    }
    if (Object.keys(changes).length > 0) {
      this.require('zonerecord', 'write')
      if (!grant.delegation.perm_write) throw forbidden("the record's delegation doesn't allow edits")
    }
  }

  // NicTool 2 lets a delegated record be deleted only through its zone's delegation
  requireRecordDelete(grant) {
    this.require('zonerecord', 'delete')
    if (grant.own) return
    if (!grant.viaZone || !grant.delegation.zone_perm_delete_records) {
      throw forbidden("the delegation doesn't allow deleting records")
    }
  }

  /**
   * The zone or record a delegation is of, with how the user reaches it:
   * { zone, record, grant }, record only for a ZONERECORD.
   */
  async requireDelegable(type, oid) {
    if (type === 'ZONE') return this.requireZone(oid)
    if (type !== 'ZONERECORD') throw new StoreInvalidError('only zones and zone records can be delegated')
    const found = await this.findRecord(await findRow(ZoneRecord, oid))
    if (!found) throw notFound('zone record', oid)
    return found
  }

  /**
   * Who may hand an object on: its owner with the delegate permission, or a
   * group it was delegated to with perm_delegate. NicTool 2 lets a record
   * reached through its zone's delegation be handed on by neither.
   */
  requireDelegate(type, grant) {
    this.require(type === 'ZONE' ? 'zone' : 'zonerecord', 'delegate')
    if (grant.own) return
    if (!grant.delegation?.perm_delegate || grant.viaZone)
      throw forbidden("the delegation doesn't allow delegating")
  }

  /**
   * The permissions this user can pass on, as NicTool 2 caps them: each by
   * the user's own permission and, on a delegated object, by the delegation.
   */
  grantable(type, grant, perms) {
    const caps =
      type === 'ZONE'
        ? {
            perm_write: 'zone_write',
            zone_perm_add_records: 'zonerecord_create',
            zone_perm_delete_records: 'zonerecord_delete',
          }
        : { perm_write: 'zonerecord_write', zone_perm_add_records: null, zone_perm_delete_records: null }
    return Object.fromEntries(
      Object.entries(perms)
        .filter(([, value]) => value !== undefined)
        .map(([field, value]) => {
          const cap = caps[field]
          const allowed =
            cap !== null && (!cap || holds(this.permissions, cap)) && (grant.own || grant.delegation[field])
          return [field, Boolean(value) && allowed]
        }),
    )
  }

  async canReadPermission(permission) {
    const { user, group } = permission
    const row = user?.id ? await findRow(User, user.id) : await findRow(Group, group?.id)
    return Boolean(row) && this.covers(user?.id ? row.gid : row.id)
  }

  /** A /permission route edits its user or group; after is undefined to remove. */
  async requirePermissionChange({ uid, gid }, after) {
    if (!uid && gid === undefined) throw new StoreInvalidError('a permission needs a user or group')
    const [repo, type, id] = uid ? [User, 'user', uid] : [Group, 'group', gid]
    const row = await this.requireRow(repo, type, id)
    if (type === 'user' && row.id === this.uid) throw forbidden("you can't change your own permissions")
    if (type === 'group' && row.id === this.gid) throw forbidden("you can't change your own group")
    this.require(type, 'write')

    const group = await groupPermissions(type === 'user' ? row.gid : row.id)
    const before = (type === 'user' && (await Permission.get({ uid: row.id }))) || group
    this.requireGrant(before, after ?? (type === 'user' ? group : {}))
    if (after?.nameserver?.usable) {
      await this.requireNameservers(after.nameserver.usable, group?.nameserver?.usable)
    }
  }
}
