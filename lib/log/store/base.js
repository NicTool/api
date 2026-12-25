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

/**
 * Writes the history NicTool 2 keeps: a row in the object's own log table and
 * an entry in nt_user_global_log that points at it.
 *
 * Store contract:
 *   insert(table, row) → id, where table is zone_log, zone_record_log or user_global_log
 *   find(table, where) → rows
 */
class LogBase {
  /**
   * After a zone was created, changed or deleted. With previous, the action
   * follows from the difference, and an edit that changed nothing logs nothing.
   */
  // The change is already saved, so a failed log entry is reported rather than
  // turning a successful request into an error the client might retry.
  async zone(uid, change) {
    return this.#report('zone', async () => this.#logZone(uid, await resolve(change)))
  }

  /** After a record was created, changed or deleted, as zone() does for zones. */
  async zoneRecord(uid, change) {
    return this.#report('zone record', async () => this.#logZoneRecord(uid, await resolve(change)))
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
    const after = zoneColumns(zone)
    if (!previous) return this.#zoneEntry(uid, 'added', after, 'creation')

    const before = zoneColumns(previous)
    if (zone.deleted && !previous.deleted) return this.#zoneEntry(uid, 'deleted', after, 'deleted zone')
    if (!zone.deleted && previous.deleted) await this.#zoneEntry(uid, 'recovered', after, 'recovered zone')
    if (zone.gid !== previous.gid) {
      const [from, to] = await Promise.all([groupName(previous.gid), groupName(zone.gid)])
      await this.#zoneEntry(uid, 'moved', after, `moved from ${from} to ${to}`)
    }
    const changes = describeChanges(before, after, ZONE_FIELDS)
    if (changes) await this.#zoneEntry(uid, 'modified', after, changes)
  }

  async #logZoneRecord(uid, { record, previous, zone }) {
    if (!record || !zone) return
    const after = recordColumns(record)
    const title = recordTitle(after.name, zone.zone)
    if (!previous) return this.#recordEntry(uid, 'added', after, title, 'initial creation')

    if (record.deleted && !previous.deleted) {
      return this.#recordEntry(uid, 'deleted', after, title, `deleted record from ${zone.zone}`)
    }
    if (!record.deleted && previous.deleted) {
      const settings = [record.type, after.weight ?? '', after.address].join(' ')
      return this.#recordEntry(uid, 'recovered', after, title, `recovered previous settings (${settings})`)
    }
    const changes = describeChanges(recordColumns(previous), after, ['nt_zone_id', ...RECORD_FIELDS])
    if (changes) await this.#recordEntry(uid, 'modified', after, title, changes)
  }

  async #zoneEntry(uid, action, row, description) {
    const timestamp = now()
    const logId = await this.insert('zone_log', { ...row, nt_user_id: uid, action, timestamp })
    return this.#globalEntry(uid, timestamp, action, 'zone', row.nt_zone_id, logId, row.zone, description)
  }

  async #recordEntry(uid, action, row, title, description) {
    const timestamp = now()
    const logId = await this.insert('zone_record_log', { ...row, nt_user_id: uid, action, timestamp })
    return this.#globalEntry(
      uid,
      timestamp,
      action,
      'zone_record',
      row.nt_zone_record_id,
      logId,
      title,
      description,
    )
  }

  // The column holds 255 characters, and strict sql_mode refuses a longer value,
  // or one cut through a surrogate pair.
  #globalEntry(uid, timestamp, action, object, objectId, logId, title, description) {
    return this.insert('user_global_log', {
      nt_user_id: uid,
      timestamp,
      action,
      object,
      object_id: objectId,
      log_entry_id: logId,
      title,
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
}

const now = () => Math.floor(Date.now() / 1000)

// a change can be given as a function, so a failed lookup is reported too
const resolve = (change) => (typeof change === 'function' ? change() : change)

async function groupName(gid) {
  const [group] = await Group.get({ id: gid })
  return group?.name ?? `group ${gid}`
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

function recordTitle(name, zone) {
  return name.endsWith('.') ? name : `${name}.${zone.replace(/\.$/, '')}.`
}

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined && value !== null))
}

export default LogBase
