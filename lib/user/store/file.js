import FileStore, { claimId, removeRows, serialize } from '../../store/file.js'
import { idConflict } from '../../store/error.js'
import Config from '../../config.js'
import Credentials from '../credentials.js'
import UserBase, { inherits, refuseUsableNs, requireGroup, usernameTaken } from './base.js'
import { takePermFields, withPermFields } from '../../permission/fields.js'
import PermissionRepoFile from '../../permission/store/file.js'
import { splitQualifiedUsername } from '../qualified.js'

import { cascade } from '../../references.js'

const permissions = new PermissionRepoFile()

const boolFields = ['is_admin', 'deleted']

// Read the group file directly (never via the Group module) to avoid circular imports.
async function loadGroupPerm(groupFile, gid) {
  const groups = await groupFile.load('group')
  return groups.find((g) => g.id === gid && !g.permissions?.deleted)?.permissions ?? null
}

const defaultPermissions = {
  inherit: false,
  self_write: false,
  group: { create: false, write: false, delete: false },
  nameserver: { usable: [], create: false, write: false, delete: false },
  zone: { create: false, write: false, delete: false, delegate: false },
  zonerecord: { create: false, write: false, delete: false, delegate: false },
  user: { create: false, write: false, delete: false },
}

async function newPermissions(user, permissionFields) {
  return withPermFields(
    {
      ...defaultPermissions,
      id: await permissions.allocateId(),
      user: { ...defaultPermissions.user, id: user.id },
      group: { ...defaultPermissions.group, id: user.gid },
    },
    permissionFields,
  )
}

class UserRepoFile extends UserBase {
  constructor(args = {}) {
    super(args)
    this.cfg = Config.getSync('http')
    this.file = new FileStore('user')
    this.groupFile = new FileStore('group')
  }

  async _load() {
    const users = await this.file.load('user')
    // 3.0.5 and older saved these on the user itself, where they fail the response schema
    for (const user of users) {
      takePermFields(user)
      delete user.usable_ns
    }
    return users
  }

  _postProcess(u, deletedArg) {
    const r = { ...u }
    // Remove sensitive credential fields — these are stored internally but never
    // exposed via get().  authenticate() reads the raw record directly.
    delete r.password
    delete r.pass_salt
    for (const b of boolFields) r[b] = Boolean(r[b])
    if (r.permissions?.deleted) delete r.permissions
    if (r.permissions) {
      r.inherit_group_permissions = r.permissions.inherit !== false
    }
    if (deletedArg === false) delete r.deleted
    return r
  }

  async authenticate(authTry) {
    const { username, groupName } = splitQualifiedUsername(authTry.username, this.cfg.group ?? 'NicTool')
    const groups = await this.groupFile.load('group')

    const users = await this._load()
    for (const u of users) {
      if (u.username !== username) continue
      if (u.deleted) continue
      const group = groups.find((g) => g.id === u.gid && g.name === groupName && !g.deleted)
      if (!group) continue

      const { valid, needsUpgrade } = await Credentials.validPassword(
        authTry.password,
        u.password,
        authTry.username,
        u.pass_salt,
      )
      if (valid) {
        // best effort, as in the MySQL repo: a failed rewrite must not cost
        // the user their login
        if (needsUpgrade) {
          try {
            const upgraded = await Credentials.forStorage(authTry.password)
            await this.file.mutate('user', (current) => {
              const row = current.find((c) => c.id === u.id)
              if (row?.password !== u.password || row.pass_salt !== u.pass_salt) return false
              Object.assign(row, upgraded)
            })
          } catch (err) {
            console.warn('password hash upgrade failed for user %s', authTry.username, err)
          }
        }

        const result = { ...u }
        for (const f of ['password', 'pass_salt', 'permissions']) delete result[f]
        const g = { id: result.gid, name: group.name }
        delete result.gid
        return { user: result, group: g }
      }
    }
  }

  async isAdmin(id) {
    const user = (await this._load()).find((u) => u.id === id && !u.deleted)
    if (!user?.is_admin) return false
    return (await this.groupFile.load('group')).some((g) => g.id === user.gid && !g.deleted)
  }

  async checkPassword({ id, password }) {
    const user = (await this._load()).find((u) => u.id === id)
    if (!user) return undefined
    return (await Credentials.validPassword(password, user.password, user.username, user.pass_salt)).valid
  }

  async get(args) {
    args = JSON.parse(JSON.stringify(args))
    const deletedArg = args.deleted ?? false

    let users = await this._load()

    if (args.id !== undefined) users = users.filter((u) => u.id === args.id)
    if (args.gid !== undefined) users = users.filter((u) => u.gid === args.gid)
    if (args.username !== undefined) users = users.filter((u) => u.username === args.username)
    if (deletedArg === false) users = users.filter((u) => !u.deleted)
    else if (deletedArg !== undefined) users = users.filter((u) => Boolean(u.deleted) === Boolean(deletedArg))

    const result = []
    for (const u of users) {
      const r = this._postProcess(u, deletedArg)
      const groupPerm = await loadGroupPerm(this.groupFile, u.gid)
      if (r.permissions) {
        const usable = groupPerm?.nameserver?.usable ?? []
        r.permissions = { ...r.permissions, nameserver: { ...r.permissions.nameserver, usable } }
      } else {
        // Inheriting user: attach the group's inline permissions
        if (groupPerm) {
          r.permissions = JSON.parse(JSON.stringify(groupPerm))
          r.inherit_group_permissions = true
        }
      }
      result.push(r)
    }
    return result
  }

  async count(args = {}) {
    args = JSON.parse(JSON.stringify(args))
    const deletedArg = args.deleted ?? false

    let users = await this._load()

    if (args.id !== undefined) users = users.filter((u) => u.id === args.id)
    if (args.gid !== undefined) users = users.filter((u) => u.gid === args.gid)
    if (args.username !== undefined) users = users.filter((u) => u.username === args.username)
    if (deletedArg === false) users = users.filter((u) => !u.deleted)
    else if (deletedArg !== undefined) users = users.filter((u) => Boolean(u.deleted) === Boolean(deletedArg))

    return users.length
  }

  async create(args, options) {
    args = JSON.parse(JSON.stringify(args))

    refuseUsableNs(args)
    const permissionFields = takePermFields(args)
    const inherit = inherits(args, permissionFields)
    delete args.inherit_group_permissions

    if (args.password) {
      Object.assign(args, await Credentials.forStorage(args.password, args.pass_salt))
    }

    return serialize('permission create', () =>
      this.file.mutate('user', async (users, data, keep) => {
        if (args.id !== undefined && users.some((user) => user.id === args.id)) {
          return keep(idConflict('user', args.id, options))
        }

        const groups = await this.groupFile.load('group')
        if (args.deleted) requireGroup(groups, args.gid)
        else usernameTaken(users, groups, args)
        args.id = claimId(users, data, args.id)

        if (inherit === false) {
          args.permissions = await newPermissions(args, permissionFields)
        }

        users.push(args)
        return args.id
      }),
    )
  }

  async put(args) {
    if (!args.id) return false
    args = JSON.parse(JSON.stringify(args))

    refuseUsableNs(args)
    const permissionFields = takePermFields(args)
    const inherit = inherits(args, permissionFields)
    delete args.inherit_group_permissions

    return serialize('permission create', () =>
      this.file.mutate('user', async (users) => {
        const idx = users.findIndex((u) => u.id === args.id)
        if (idx === -1) return false

        const next = { ...users[idx], ...args }
        const claimsName = args.username !== undefined || args.gid !== undefined || args.deleted !== undefined
        if (claimsName && !next.deleted) usernameTaken(users, await this.groupFile.load('group'), next)
        else if (args.gid !== undefined) requireGroup(await this.groupFile.load('group'), args.gid)

        if (inherit === true) {
          delete users[idx].permissions
        } else if (inherit === false && (!users[idx].permissions || users[idx].permissions.deleted)) {
          users[idx].permissions = await newPermissions(next, permissionFields)
        } else if (inherit === false) {
          users[idx].permissions = withPermFields(users[idx].permissions, permissionFields)
          users[idx].permissions.inherit = false
        }

        if (args.gid !== undefined && users[idx].permissions?.group) {
          users[idx].permissions.group.id = args.gid
        }
        users[idx] = { ...users[idx], ...args }
        return true
      }),
    )
  }

  async delete(args) {
    if (!(args.deleted ?? true)) return this.put({ id: args.id, deleted: false })
    return this.file.mutate('user', (users) => {
      const row = users.find((u) => u.id === args.id)
      if (!row) return false
      row.deleted = args.deleted ?? true
      return true
    })
  }

  async destroy(args) {
    if (!(await this._load()).some((u) => u.id === args.id)) return false
    await cascade('user', args.id)
    return this.file.mutate('user', (users) => removeRows(users, (u) => u.id === args.id) > 0)
  }
}

export default UserRepoFile
