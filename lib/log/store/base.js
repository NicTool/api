import { PERM_FIELDS } from '../../delegation/store/base.js'
import Group from '../../group/index.js'
import { objectToDb } from '../../zone_record/columns.js'

const ZONE_FIELDS = [
  'zone',
  'mailaddr',
  'description',
  'serial',
  'refresh',
  'retry',
  'expire',
  'minimum',
  'ttl',
]
const RECORD_FIELDS = [
  'name',
  'ttl',
  'description',
  'type_id',
  'address',
  'weight',
  'priority',
  'other',
  'location',
]
const USER_FIELDS = ['first_name', 'last_name', 'username', 'email']
const NAMESERVER_FIELDS = [
  'name',
  'ttl',
  'description',
  'address',
  'address6',
  'export_type_id',
  'logdir',
  'datadir',
  'export_interval',
  'export_serials',
]

// the column of each log table that nt_user_global_log.object_id copies
const OBJECT_ID = {
  zone: 'nt_zone_id',
  zone_record: 'nt_zone_record_id',
  group: 'modified_group_id',
  user: 'modified_user_id',
  nameserver: 'nt_nameserver_id',
}

/**
 * Writes the history NicTool 2 keeps: a row in the object's own log table and
 * an entry in nt_user_global_log that points at it.
 *
 * Each method is called after an object was created, changed or deleted. With
 * previous, the action follows from the difference, and an edit that changed
 * nothing logs nothing. The change is already saved, so a failed log entry is
 * reported rather than turning a successful request into an error the client
 * might retry. A change can be given as a function, so a failed lookup of it
 * is reported too.
 *
 * Store contract:
 *   insert(table, row) → id, where table is <object>_log or user_global_log
 *   find(table, where) → rows
 *   nameserverTypeId(type) → the export type's id
 */
class LogBase {
  async zone(uid, change) {
    return this.#report('zone', async () => this.#logZone(uid, await resolve(change)))
  }

  async zoneRecord(uid, change) {
    return this.#report('zone record', async () => this.#logZoneRecord(uid, await resolve(change)))
  }

  async group(uid, change) {
    return this.#report('group', async () => this.#logGroup(uid, await resolve(change)))
  }

  /** change.passwordChanged says whether the edit set a password, which a read never returns. */
  async user(uid, change) {
    return this.#report('user', async () => this.#logUser(uid, await resolve(change)))
  }

  async nameserver(uid, change) {
    return this.#report('nameserver', async () => this.#logNameserver(uid, await resolve(change)))
  }

  /**
   * A delegation was made, changed or removed: change is { delegation,
   * previous, removed, username, zone, record }, with the delegated record,
   * if it is one, and its zone.
   */
  async delegation(uid, change) {
    return this.#report('delegation', async () => this.#logDelegation(uid, await resolve(change)))
  }

  async #report(object, write) {
    try {
      await write()
    } catch (err) {
      console.error(`Couldn't log a ${object} change: ${err.message}`)
    }
  }

  async #logZone(uid, { zone, previous }) {
    if (!zone) return
    const row = zoneColumns(zone)
    const entry = (action, description) => this.#entry(uid, 'zone', action, row, zone.zone, description)
    if (!previous) return entry('added', 'creation')

    if (zone.deleted && !previous.deleted) return entry('deleted', 'deleted zone')
    if (!zone.deleted && previous.deleted) await entry('recovered', 'recovered zone')
    if (zone.gid !== previous.gid) await entry('moved', await movedBetween(previous.gid, zone.gid))
    const changes = describeChanges(zoneColumns(previous), row, ZONE_FIELDS)
    if (changes) await entry('modified', changes)
  }

  async #logZoneRecord(uid, { record, previous, zone }) {
    if (!record || !zone) return
    const row = recordColumns(record)
    const title = recordTitle(row.name, zone.zone)
    const entry = (action, description) => this.#entry(uid, 'zone_record', action, row, title, description)
    if (!previous) return entry('added', 'initial creation')

    if (record.deleted && !previous.deleted) return entry('deleted', `deleted record from ${zone.zone}`)
    if (!record.deleted && previous.deleted) {
      const settings = [record.type, row.weight ?? '', row.address].join(' ')
      return entry('recovered', `recovered previous settings (${settings})`)
    }
    const changes = describeChanges(recordColumns(previous), row, ['nt_zone_id', ...RECORD_FIELDS])
    if (changes) await entry('modified', changes)
  }

  async #logGroup(uid, { group, previous }) {
    if (!group) return
    const row = groupColumns(group, { added: !previous })
    const entry = (action, description) => this.#entry(uid, 'group', action, row, group.name, description)
    if (!previous) return entry('added', 'initial creation')

    if (group.deleted && !previous.deleted) return entry('deleted', 'deleted group')
    const changes = await this.#lifecycle('group', group, previous, previous.parent_gid, group.parent_gid)
    changes.push(describeChanges(groupColumns(previous), row, ['name']))
    for (const [action, description] of entries(changes)) await entry(action, description)
  }

  async #logUser(uid, { user, previous, passwordChanged }) {
    if (!user) return
    const row = userColumns(user)
    const entry = (action, description) => this.#entry(uid, 'user', action, row, user.username, description)
    if (!previous) return entry('added', 'initial user creation')

    if (user.deleted && !previous.deleted) return entry('deleted', 'deleted user')
    const changes = await this.#lifecycle('user', user, previous, previous.gid, user.gid)
    changes.push(describeChanges(userColumns(previous), row, USER_FIELDS))
    if (passwordChanged) changes.push('changed password')
    for (const [action, description] of entries(changes)) await entry(action, description)
  }

  async #logNameserver(uid, { nameserver, previous }) {
    if (!nameserver) return
    const row = await this.#nameserverColumns(nameserver)
    const entry = (action, description) =>
      this.#entry(uid, 'nameserver', action, row, nameserver.name, description)
    if (!previous) return entry('added', 'initial nameserver creation')

    if (nameserver.deleted && !previous.deleted) return entry('deleted', 'deleted nameserver')
    const changes = await this.#lifecycle('nameserver', nameserver, previous, previous.gid, nameserver.gid)
    changes.push(describeChanges(await this.#nameserverColumns(previous), row, NAMESERVER_FIELDS))
    for (const [action, description] of entries(changes)) await entry(action, description)
  }

  async #logDelegation(uid, { delegation, previous, removed, username, zone, record }) {
    const [action, description] = removed
      ? ['deleted', 'removed delegation']
      : previous
        ? ['modified', describeChanges(delegateColumns(previous), delegateColumns(delegation), PERM_FIELDS)]
        : ['delegated', 'initial delegation']
    if (!description) return

    const { gid, oid, type } = delegation
    const timestamp = now()
    const logId = await this.insert('delegate_log', {
      nt_user_id: uid,
      nt_user_name: username,
      action,
      nt_object_type: type,
      nt_object_id: oid,
      nt_group_id: gid,
      timestamp,
      ...delegateColumns(delegation),
    })
    await this.insert('user_global_log', {
      nt_user_id: uid,
      timestamp,
      action: { deleted: 'removed delegation', modified: 'modified delegation' }[action] ?? action,
      object: record ? 'zone_record' : 'zone',
      object_id: oid,
      log_entry_id: logId,
      title: record ? recordTitle(recordColumns(record).name, zone.zone) : zone.zone,
      description,
      target: 'group',
      target_id: gid,
      target_name: await groupName(gid),
    })
  }

  /**
   * The recovery or move of a group, user or nameserver, as [action,
   * description] pairs ahead of its other changes. Their log tables have no
   * 'recovered' action, so a recovery is logged as a modification.
   */
  async #lifecycle(object, current, previous, fromGid, toGid) {
    const changes = []
    if (!current.deleted && previous.deleted) changes.push(['modified', `recovered ${object}`])
    if (fromGid !== toGid) changes.push(['moved', await movedBetween(fromGid, toGid)])
    return changes
  }

  async #nameserverColumns(ns) {
    return compact({
      nt_group_id: ns.gid,
      nt_nameserver_id: ns.id,
      name: ns.name,
      ttl: ns.ttl,
      description: ns.description,
      address: ns.address,
      address6: ns.address6,
      export_type_id: ns.type === undefined ? undefined : await this.nameserverTypeId(ns.type),
      logdir: ns.logdir,
      datadir: ns.datadir,
      export_interval: ns.export?.interval,
      export_serials: ns.export?.serials === undefined ? undefined : Number(ns.export.serials),
    })
  }

  async #entry(uid, object, action, row, title, description) {
    const timestamp = now()
    const logId = await this.insert(`${object}_log`, { ...row, nt_user_id: uid, action, timestamp })
    return this.insert('user_global_log', {
      nt_user_id: uid,
      timestamp,
      action,
      object,
      object_id: row[OBJECT_ID[object]],
      log_entry_id: logId,
      title,
      // The column holds 255 characters, and strict sql_mode refuses a longer
      // value, or one cut through a surrogate pair.
      description: [...description].slice(0, 255).join(''),
    })
  }

  async insert() {
    throw new Error('insert() not implemented by this store')
  }

  /** The rows of one log table whose columns match where. */
  async find() {
    throw new Error('find() not implemented by this store')
  }

  async nameserverTypeId() {
    throw new Error('nameserverTypeId() not implemented by this store')
  }
}

const now = () => Math.floor(Date.now() / 1000)

const resolve = (change) => (typeof change === 'function' ? change() : change)

async function groupName(gid) {
  const [group] = await Group.get({ id: gid })
  return group?.name ?? `group ${gid}`
}

async function movedBetween(from, to) {
  const [fromName, toName] = await Promise.all([groupName(from), groupName(to)])
  return `moved from ${fromName} to ${toName}`
}

// lifecycle pairs first, then the edits, which share one 'modified' entry
function entries(changes) {
  const pairs = changes.filter(Array.isArray)
  const edits = changes.filter((change) => typeof change === 'string' && change).join(', ')
  return edits ? [...pairs, ['modified', edits]] : pairs
}

// NicTool 2's BIND nsupdate export parses "changed name from '…' " and
// "changed address from '…' " out of these, so the wording is NicTool 2's.
function describeChanges(before, after, fields) {
  const changes = []
  for (const field of fields) {
    const was = before[field] ?? ''
    const is = after[field] ?? ''
    if (String(was) === String(is)) continue
    changes.push(
      field === 'description' ? 'changed description' : `changed ${field} from '${was}' to '${is}'`,
    )
  }
  return changes.join(', ')
}

function zoneColumns(zone) {
  return compact({
    nt_zone_id: zone.id,
    nt_group_id: zone.gid,
    zone: zone.zone,
    mailaddr: zone.mailaddr,
    description: zone.description,
    serial: zone.serial,
    refresh: zone.refresh,
    retry: zone.retry,
    expire: zone.expire,
    minimum: zone.minimum,
    ttl: zone.ttl,
  })
}

function recordColumns(record) {
  const row = objectToDb(record)
  return compact({
    nt_zone_record_id: row.id,
    nt_zone_id: row.zid,
    name: row.owner,
    ...Object.fromEntries(RECORD_FIELDS.slice(1).map((field) => [field, row[field]])),
  })
}

function delegateColumns(delegation) {
  return Object.fromEntries(PERM_FIELDS.map((field) => [field, delegation[field] ? 1 : 0]))
}

function recordTitle(name, zone) {
  return name.endsWith('.') ? name : `${name}.${zone.replace(/\.$/, '')}.`
}

// NicTool 2 logs a new group under its parent; nt_group_log.nt_group_id is a
// foreign key, so a top-level group, whose parent is 0, is logged under itself.
function groupColumns(group, { added = false } = {}) {
  return compact({
    nt_group_id: added && group.parent_gid ? group.parent_gid : group.id,
    modified_group_id: group.id,
    parent_group_id: group.parent_gid,
    name: group.name,
  })
}

// nt_user_log.password, where NicTool 2 copied the hash, stays empty
function userColumns(user) {
  return compact({
    nt_group_id: user.gid,
    modified_user_id: user.id,
    first_name: user.first_name,
    last_name: user.last_name,
    username: user.username,
    email: user.email,
  })
}

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined && value !== null))
}

export default LogBase
