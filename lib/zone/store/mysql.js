import { createHash } from 'node:crypto'

import Mysql from '../../mysql.js'
import ZoneBase, {
  canonicalZoneName,
  deadNameservers,
  sortNameservers,
  recordRules,
  renames,
  zoneNameConflict,
} from './base.js'
import { nextSerial } from '../serial.js'
import { idConflict } from '../../store/error.js'
import { mapToDbColumn } from '../../util.js'

const zoneDbMap = { id: 'nt_zone_id', gid: 'nt_group_id' }
const boolFields = ['deleted']

// include_subgroups passes gid as a list of group ids; filter with IN(...).
// alsoIds adds zones outside those groups, such as ones delegated to the user.
function applyGidList(query, params, gidList, alsoIds = []) {
  if (!gidList) return [query, params]
  const connector = /\bWHERE\b/.test(query) ? ' AND' : ' WHERE'
  const inList = (ids) => (ids.length ? ids.map(() => '?').join(', ') : 'NULL')
  const also = alsoIds.length ? ` OR nt_zone_id IN (${inList(alsoIds)})` : ''
  return [
    `${query}${connector} (nt_group_id IN (${inList(gidList)})${also})`,
    [...params, ...gidList, ...alsoIds],
  ]
}

function applyZoneFilters(query, params, filters = {}) {
  let nextQuery = query
  const nextParams = [...params]

  const append = (sql) => {
    nextQuery += `${/\bWHERE\b/.test(nextQuery) ? ' AND' : ' WHERE'} ${sql}`
  }

  if (filters.zone !== undefined) {
    append('zone = ?')
    nextParams.push(filters.zone)
  }

  // utf8mb4_bin compares case-sensitively; the file stores don't
  const search = typeof filters.search === 'string' ? filters.search.trim().toLowerCase() : ''
  if (search) {
    append('(LOWER(zone) LIKE ? OR LOWER(description) LIKE ?)')
    const wildcard = `%${search}%`
    nextParams.push(wildcard, wildcard)
  }

  const zoneLike = typeof filters.zone_like === 'string' ? filters.zone_like.trim().toLowerCase() : ''
  if (zoneLike) {
    append('LOWER(zone) LIKE ?')
    nextParams.push(`%${zoneLike}%`)
  }

  const descriptionLike =
    typeof filters.description_like === 'string' ? filters.description_like.trim().toLowerCase() : ''
  if (descriptionLike) {
    append('LOWER(description) LIKE ?')
    nextParams.push(`%${descriptionLike}%`)
  }

  return [nextQuery, nextParams]
}

function zoneLockName(zone) {
  const digest = createHash('sha256').update(canonicalZoneName(zone)).digest('hex')
  return `ntz:${digest.slice(0, 60)}`
}

async function assertZoneNameAvailable(db, zone, excludeId) {
  let query = `SELECT nt_zone_id AS id FROM nt_zone
    WHERE deleted = 0 AND zone = ?`
  const params = [canonicalZoneName(zone)]
  if (excludeId !== undefined) {
    query += ' AND nt_zone_id <> ?'
    params.push(excludeId)
  }
  if ((await db.execute(`${query} LIMIT 1`, params)).length > 0) throw zoneNameConflict(zone)
}

function isTrue(value) {
  return value === true || value === 1
}

// GET_LOCK serialises writers of one name; the transaction alone can't, as
// neither sees the other's uncommitted row.
async function lockZoneName(tx, zone) {
  const [lock] = await tx.execute('SELECT GET_LOCK(?, 10) AS acquired', [zoneLockName(zone)])
  if (lock.acquired !== 1) throw new Error(`could not lock zone name ${zone}`)
}

// The share lock keeps each nameserver live until the zone's links commit.
async function liveNameservers(db, ids) {
  if (ids.length === 0) return []
  const rows = await db.execute(
    `SELECT nt_nameserver_id AS id FROM nt_nameserver
      WHERE deleted = 0 AND nt_nameserver_id IN (${ids.map(() => '?').join(',')})
      LOCK IN SHARE MODE`,
    ids,
  )
  const live = new Set(rows.map((row) => row.id))
  return ids.filter((id) => live.has(id))
}

async function assertNameserversLive(db, ids) {
  const live = await liveNameservers(db, ids)
  if (live.length < ids.length) throw deadNameservers(ids.filter((id) => !live.includes(id)))
}

async function assignedIds(tx, zid) {
  const rows = await tx.execute(
    'SELECT nt_nameserver_id AS id FROM nt_zone_nameserver WHERE nt_zone_id = ? LOCK IN SHARE MODE',
    [zid],
  )
  return sortNameservers(rows.map((row) => row.id))
}

// Record writers lock the zone row this transaction holds, so none lands under
// the old name meanwhile.
async function moveRecords(tx, zid, from, to) {
  const { default: ZoneRecord } = await import('../../zone_record/index.js')
  const { assertRenameFits, renamedOwner } = await recordRules()
  await assertRenameFits(await ZoneRecord.get({ zid }), from, to)

  const rows = await tx.execute(
    'SELECT nt_zone_record_id AS id, name FROM nt_zone_record WHERE nt_zone_id = ? FOR UPDATE',
    [zid],
  )
  const moves = rows
    .map(({ id, name }) => [id, renamedOwner(name, from, to)])
    .filter(([, name], i) => name !== rows[i].name)
  for (let at = 0; at < moves.length; at += 500) {
    const batch = moves.slice(at, at + 500)
    await tx.execute(
      `UPDATE nt_zone_record SET name = CASE nt_zone_record_id ${batch.map(() => 'WHEN ? THEN ?').join(' ')} END
        WHERE nt_zone_record_id IN (${batch.map(() => '?').join(',')})`,
      [...batch.flat(), ...batch.map(([id]) => id)],
    )
  }
}

class ZoneRepoMySQL extends ZoneBase {
  constructor(args = {}) {
    super(args)
    this.mysql = Mysql
  }

  async create(args, options) {
    if (args.id !== undefined) {
      const g = [...(await this.get({ id: args.id })), ...(await this.get({ id: args.id, deleted: true }))]
      if (g.length > 0) return idConflict('zone', args.id, options)
    }

    const { nameservers, ...zone } = args
    const insert = Mysql.insert(`nt_zone`, mapToDbColumn(zone, zoneDbMap))
    const takesName = !isTrue(zone.deleted)
    if (!takesName && !nameservers?.length) return Mysql.execute(...insert)
    return Mysql.transaction(async (tx) => {
      let ids = sortNameservers(nameservers)
      if (options?.skipDeadNameservers) ids = await liveNameservers(tx, ids)
      else if (takesName) await assertNameserversLive(tx, ids)
      if (takesName) {
        await lockZoneName(tx, zone.zone)
        await assertZoneNameAvailable(tx, zone.zone)
      }
      const id = await tx.execute(...insert)
      if (ids.length) await this._setNameservers(tx, id, ids)
      return id
    })
  }

  async _nameserverIds(zids, db = Mysql) {
    const byZone = new Map(zids.map((zid) => [zid, []]))
    if (zids.length === 0) return byZone
    const rows = await db.execute(
      `SELECT nt_zone_id, nt_nameserver_id FROM nt_zone_nameserver
        WHERE nt_zone_id IN (${zids.map(() => '?').join(',')})
        ORDER BY nt_nameserver_id`,
      zids,
    )
    for (const row of rows) byZone.get(row.nt_zone_id).push(row.nt_nameserver_id)
    return byZone
  }

  async _setNameservers(db, zid, nameservers) {
    await db.execute('DELETE FROM nt_zone_nameserver WHERE nt_zone_id = ?', [zid])
    const ids = sortNameservers(nameservers)
    if (ids.length === 0) return
    await db.execute(
      `INSERT INTO nt_zone_nameserver (nt_zone_id, nt_nameserver_id) VALUES ${ids.map(() => '(?,?)').join(',')}`,
      ids.flatMap((nsid) => [zid, nsid]),
    )
  }

  async get(args) {
    args = JSON.parse(JSON.stringify(args))
    args.deleted = args.deleted ?? false

    const gidList = Array.isArray(args.gid) ? args.gid : null
    if (gidList) delete args.gid
    const alsoIds = args.also_id ?? []
    delete args.also_id

    const filters = {
      zone: args.zone,
      search: args.search,
      zone_like: args.zone_like,
      description_like: args.description_like,
    }
    delete args.zone
    delete args.search
    delete args.zone_like
    delete args.description_like

    const sortByMap = {
      id: 'nt_zone_id',
      zone: 'zone',
      description: 'description',
      last_modified: 'last_modified',
    }
    const sortBy = sortByMap[args.sort_by] ?? 'zone'
    const sortDir = args.sort_dir === 'desc' ? 'DESC' : 'ASC'
    delete args.sort_by
    delete args.sort_dir

    const limit = Number.isInteger(args.limit) ? args.limit : undefined
    delete args.limit
    const offset = Number.isInteger(args.offset) ? Math.max(0, args.offset) : 0
    delete args.offset

    const sqlLimit = limit === undefined ? '' : ` LIMIT ${Math.max(1, limit)} OFFSET ${offset}`

    const [query, params] = Mysql.select(
      `SELECT nt_zone_id AS id
        , nt_group_id AS gid
        , zone
        , mailaddr
        , description
        , serial
        , refresh
        , retry
        , expire
        , minimum
        , ttl
        , last_modified
        , last_publish
        , deleted
      FROM nt_zone`,
      mapToDbColumn(args, zoneDbMap),
    )

    let [finalQuery, finalParams] = applyZoneFilters(query, params, filters)
    ;[finalQuery, finalParams] = applyGidList(finalQuery, finalParams, gidList, alsoIds)
    finalQuery += ` ORDER BY ${sortBy} ${sortDir}`

    const rows = await Mysql.execute(`${finalQuery}${sqlLimit}`, finalParams)
    const nameservers = await this._nameserverIds(rows.map((row) => row.id))
    for (const row of rows) {
      row.nameservers = nameservers.get(row.id)
      for (const b of boolFields) {
        row[b] = row[b] === 1
      }
      for (const f of ['description', 'location']) {
        if ([null].includes(row[f])) row[f] = ''
      }

      // Coerce legacy DB NULLs to sane defaults so responses validate
      const zoneDefaults = {
        minimum: 3600,
        ttl: 3600,
        refresh: 86400,
        retry: 7200,
        expire: 1209600,
      }
      for (const [f, val] of Object.entries(zoneDefaults)) {
        if ([null, undefined].includes(row[f])) row[f] = val
      }

      if ([null, undefined].includes(row.serial)) row.serial = 0

      if (row['last_publish'] === undefined) delete row['last_publish']
      if (/00:00:00/.test(row['last_publish'])) row['last_publish'] = null
      if (args.deleted === false) delete row.deleted
    }

    return rows
  }

  async count(args = {}) {
    args = JSON.parse(JSON.stringify(args))
    args.deleted = args.deleted ?? false

    const gidList = Array.isArray(args.gid) ? args.gid : null
    if (gidList) delete args.gid
    const alsoIds = args.also_id ?? []
    delete args.also_id

    const filters = {
      zone: args.zone,
      search: args.search,
      zone_like: args.zone_like,
      description_like: args.description_like,
    }
    delete args.zone
    delete args.search
    delete args.zone_like
    delete args.description_like

    const [query, params] = Mysql.select(
      `SELECT COUNT(*) AS total
      FROM nt_zone`,
      mapToDbColumn(args, zoneDbMap),
    )

    let [finalQuery, finalParams] = applyZoneFilters(query, params, filters)
    ;[finalQuery, finalParams] = applyGidList(finalQuery, finalParams, gidList, alsoIds)
    const rows = await Mysql.execute(finalQuery, finalParams)
    return rows?.[0]?.total ?? 0
  }

  async put(args) {
    if (!args.id) return false
    const { id, nameservers, serial, ...changes } = args
    if (Object.keys(args).length === 1) return false
    const update = Object.keys(changes).length
      ? Mysql.update(`nt_zone`, { nt_zone_id: id }, mapToDbColumn(changes, zoneDbMap))
      : undefined

    const deleted = changes.deleted === undefined ? undefined : isTrue(changes.deleted)
    // The row lock serialises writers of one zone, so no two take one serial. A
    // rename or restore checks a name and state that can't change under it, and
    // replacements of the nameserver set can't interleave their DELETEs and
    // INSERTs into the union. nt_zone_nameserver has no foreign key, so this
    // read is also what keeps a missing zone from gaining assignments.
    return Mysql.transaction(async (tx) => {
      const [row] = await tx.execute(
        'SELECT zone, deleted, serial FROM nt_zone WHERE nt_zone_id = ? FOR UPDATE',
        [id],
      )
      if (!row) return false
      const live = !(deleted ?? Boolean(row.deleted))
      // Before any plain read, as MariaDB refuses a locking read of a row
      // changed since the snapshot that read takes.
      if (live && (nameservers !== undefined || Boolean(row.deleted))) {
        const ids = nameservers === undefined ? await assignedIds(tx, id) : sortNameservers(nameservers)
        await assertNameserversLive(tx, ids)
      }
      if (live && (changes.zone !== undefined || Boolean(row.deleted))) {
        const zone = changes.zone ?? row.zone
        await lockZoneName(tx, zone)
        await assertZoneNameAvailable(tx, zone, id)
      }
      if (renames(row.zone, changes.zone)) await moveRecords(tx, id, row.zone, changes.zone)

      let changed = false
      if (update) changed = (await tx.execute(...update)).changedRows === 1
      if (nameservers !== undefined) {
        const before = (await this._nameserverIds([id], tx)).get(id)
        if (before.join() !== sortNameservers(nameservers).join()) {
          await this._setNameservers(tx, id, nameservers)
          changed = true
        }
      }
      const setsSerial = serial !== undefined && serial !== row.serial
      if (!changed && !setsSerial) return false
      await tx.execute('UPDATE nt_zone SET serial = ? WHERE nt_zone_id = ?', [
        setsSerial ? serial : nextSerial(row.serial),
        id,
      ])
      return true
    })
  }

  async delete(args) {
    if (args.deleted === false || args.deleted === 0) return this.put({ id: args.id, deleted: false })
    const r = await Mysql.execute(
      ...Mysql.update(
        `nt_zone`,
        { nt_zone_id: args.id },
        {
          deleted: args.deleted ?? 1,
        },
      ),
    )
    return r.changedRows === 1
  }

  async destroy(args) {
    // nt_zone_nameserver has no foreign key to cascade from nt_zone
    await Mysql.execute('DELETE FROM nt_zone_nameserver WHERE nt_zone_id = ?', [args.id])
    const r = await Mysql.execute(...Mysql.delete(`nt_zone`, { nt_zone_id: args.id }))
    return r.affectedRows === 1
  }

  disconnect() {
    return this.mysql?.disconnect()
  }

  async nameserversFor(zid) {
    return Mysql.execute(
      `SELECT z.zone, n.name, n.ttl
         FROM nt_zone_nameserver nzns
         JOIN nt_nameserver n ON n.nt_nameserver_id = nzns.nt_nameserver_id
         JOIN nt_zone z       ON z.nt_zone_id       = nzns.nt_zone_id
        WHERE nzns.nt_zone_id = ? AND n.deleted = 0
        ORDER BY n.nt_nameserver_id`,
      [zid],
    )
  }
}

export { zoneLockName }
export default ZoneRepoMySQL
