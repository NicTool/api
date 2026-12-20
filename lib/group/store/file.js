import FileStore, { claimId, removeRows, serialize } from '../../store/file.js'
import { idConflict } from '../../store/error.js'

import GroupBase, { circularParent, missingParent, sameGroupName, siblingNameTaken } from './base.js'
import { groupNameTaken } from '../../user/store/base.js'
import { takePermFields, withPermFields } from '../../permission/fields.js'
import PermissionRepoFile from '../../permission/store/file.js'

import { cascade } from '../../references.js'

const permissions = new PermissionRepoFile()

const defaultPermissions = {
  inherit: false,
  self_write: false,
  group: { create: false, write: false, delete: false },
  nameserver: { usable: [], create: false, write: false, delete: false },
  zone: { create: false, write: false, delete: false, delegate: false },
  zonerecord: { create: false, write: false, delete: false, delegate: false },
  user: { create: false, write: false, delete: false },
}

async function newPermissions(group, usable_ns, permissionFields) {
  return withPermFields(
    {
      ...defaultPermissions,
      id: await permissions.allocateId(),
      name: `Group ${group.name} perms`,
      group: { ...defaultPermissions.group, id: group.id },
      nameserver: { ...defaultPermissions.nameserver, usable: Array.isArray(usable_ns) ? usable_ns : [] },
    },
    permissionFields,
  )
}

class GroupRepoFile extends GroupBase {
  constructor(args = {}) {
    super(args)
    this.file = new FileStore('group')
    this.userFile = new FileStore('user')
  }

  async _load() {
    const groups = await this.file.load('group')
    // 3.0.5 and older saved these on the group itself, where they fail the response schema
    for (const group of groups) takePermFields(group)
    return groups
  }

  _postProcess(row, deletedArg) {
    const r = JSON.parse(JSON.stringify(row))
    r.deleted = Boolean(r.deleted)
    r.parent_gid ??= 0
    if (r.permissions?.deleted) delete r.permissions
    if (r.permissions?.nameserver && !Array.isArray(r.permissions.nameserver.usable)) {
      r.permissions.nameserver.usable = []
    }
    if (deletedArg === false) delete r.deleted
    return r
  }

  // BFS over parent_gid relationships to collect all descendant group ids.
  _collectSubgroupIds(groups, gid) {
    const ids = []
    const queue = [gid]
    while (queue.length) {
      const cur = queue.shift()
      for (const g of groups) {
        if ((g.parent_gid ?? 0) === cur && !ids.includes(g.id)) {
          ids.push(g.id)
          queue.push(g.id)
        }
      }
    }
    return ids
  }

  async subgroupGids(rootGid) {
    const groups = await this._load()
    return [rootGid, ...this._collectSubgroupIds(groups, rootGid)]
  }

  async create(args, options) {
    args = JSON.parse(JSON.stringify(args))
    const usable_ns = args.usable_ns ?? []
    delete args.usable_ns
    const permissionFields = takePermFields(args)

    return serialize('permission create', () =>
      this.file.mutate('group', async (groups, data, keep) => {
        if (args.id !== undefined && groups.some((group) => group.id === args.id)) {
          return keep(idConflict('group', args.id, options))
        }

        args.parent_gid ??= 0
        if (args.parent_gid !== 0 && !groups.some((g) => g.id === args.parent_gid)) {
          throw missingParent(args.parent_gid)
        }
        args.id = claimId(groups, data, args.id)
        if (!args.deleted) {
          groupNameTaken(await this.userFile.load('user'), [...groups, args], args.id, args.name)
          siblingNameTaken(groups, args.id, args.parent_gid, args.name)
        }

        const gid = args.id
        args.permissions = await newPermissions(args, usable_ns, permissionFields)

        groups.push(args)
        return gid
      }),
    )
  }

  async get(args_orig) {
    const args = JSON.parse(JSON.stringify(args_orig))
    const deletedArg = args.deleted ?? false
    const include_subgroups = args.include_subgroups === true

    let groups = await this._load()

    if (args.id !== undefined) {
      if (include_subgroups) {
        const subIds = this._collectSubgroupIds(groups, args.id)
        const allIds = [args.id, ...subIds]
        groups = groups.filter((g) => allIds.includes(g.id))
      } else {
        groups = groups.filter((g) => g.id === args.id)
      }
    }

    if (args.parent_gid !== undefined) groups = groups.filter((g) => (g.parent_gid ?? 0) === args.parent_gid)
    if (args.name !== undefined) groups = groups.filter((g) => sameGroupName(g.name, args.name))

    if (deletedArg === false) groups = groups.filter((g) => !g.deleted)
    else if (deletedArg !== undefined)
      groups = groups.filter((g) => Boolean(g.deleted) === Boolean(deletedArg))

    return groups.map((g) => this._postProcess(g, deletedArg))
  }

  async put(args) {
    if (!args.id) return false
    args = JSON.parse(JSON.stringify(args))
    const id = args.id
    delete args.id

    const usable_ns = args.usable_ns
    delete args.usable_ns
    const permissionFields = takePermFields(args)

    return serialize('permission create', () =>
      this.file.mutate('group', async (groups) => {
        const idx = groups.findIndex((g) => g.id === id)
        if (idx === -1) return false

        if (args.parent_gid && args.parent_gid !== groups[idx].parent_gid) {
          if (!groups.some((g) => g.id === args.parent_gid)) throw missingParent(args.parent_gid)
          if ([id, ...this._collectSubgroupIds(groups, id)].includes(args.parent_gid)) {
            throw circularParent(id, args.parent_gid)
          }
        }

        const next = { ...groups[idx], ...args }
        const claimsName = args.name !== undefined || args.deleted !== undefined
        if ((claimsName || args.parent_gid !== undefined) && !next.deleted) {
          if (claimsName) groupNameTaken(await this.userFile.load('user'), groups, id, next.name)
          siblingNameTaken(groups, id, next.parent_gid ?? 0, next.name)
        }

        const held = groups[idx].permissions
        if (held && !held.deleted) {
          next.permissions = withPermFields(held, permissionFields)
          if (usable_ns !== undefined) {
            next.permissions.nameserver = {
              ...next.permissions.nameserver,
              usable: Array.isArray(usable_ns) ? usable_ns : [],
            }
          }
        } else if (Object.keys(permissionFields).length > 0) {
          next.permissions = await newPermissions(next, usable_ns, permissionFields)
        }

        groups[idx] = next
        return true
      }),
    )
  }

  async delete(args) {
    if (!(args.deleted ?? true)) return this.put({ id: args.id, deleted: false })
    return this.file.mutate('group', (groups) => {
      const row = groups.find((g) => g.id === args.id)
      if (!row) return false
      row.deleted = args.deleted ?? true
      return true
    })
  }

  async destroy(args) {
    if (!(await this._load()).some((g) => g.id === args.id)) return false
    await cascade('group', args.id)
    return this.file.mutate('group', (groups) => removeRows(groups, (g) => g.id === args.id) > 0)
  }
}

export default GroupRepoFile
