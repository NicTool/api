import * as RR from '@nictool/dns-resource-record'
import { getMap, unApplyMap } from '@nictool/dns-resource-record'
import ZoneRecordBase, {
  assertFits,
  assertUnique,
  checkPut,
  checkRecord,
  mainField,
  mergeChanges,
  ownerSpellings,
  takesNewIdentity,
} from './base.js'

import Mysql from '../../mysql.js'
import { objectToDb } from '../columns.js'
import { nextSerial } from '../../zone/serial.js'
import { idConflict, StoreConflictError, StoreInvalidError } from '../../store/error.js'
import { mapToDbColumn } from '../../util.js'

const zrDbMap = { id: 'nt_zone_record_id', zid: 'nt_zone_id', owner: 'name' }
// what put() may write; a field the type doesn't map stays out of the SET
const columns = new Set([
  'zid',
  'owner',
  'ttl',
  'description',
  'type_id',
  'address',
  'weight',
  'priority',
  'other',
  'location',
  'timestamp',
  'deleted',
])
const boolFields = ['deleted']
const keepZeroWeightFor = new Set(['SRV', 'URI'])
const keepZeroPriorityFor = new Set(['HTTPS', 'SRV', 'SVCB', 'URI'])

// a type with no rdata in the address column has no columns here to hold it
function checkStorable(type) {
  if (mainField(type) === undefined) {
    throw new StoreInvalidError(`${type} records can't be stored in mysql`)
  }
}

const sortByColumn = { id: 'nt_zone_record_id', owner: 'name', type: 'type_id', ttl: 'ttl' }

// Bumps the serial of each zone whose records fn changes, which also moves
// last_modified, what a NicTool 2 incremental export looks for. The zone lock
// comes first: it serialises a uniqueness check with the write it guards, and an
// insert that already held its foreign key's share lock could deadlock taking it.
async function editingZones(zids, fn) {
  const ids = [...new Set(zids)]
  return Mysql.transaction(async (tx) => {
    const zones = await tx.execute(
      `SELECT nt_zone_id AS id, serial FROM nt_zone
        WHERE nt_zone_id IN (${ids.map(() => '?').join(',')})
        ORDER BY nt_zone_id FOR UPDATE`,
      ids,
    )
    const result = await fn(tx)
    if (result) {
      for (const { id, serial } of zones) {
        await tx.execute('UPDATE nt_zone SET serial = ? WHERE nt_zone_id = ?', [nextSerial(serial), id])
      }
    }
    return result
  })
}

// utf8mb4_bin compares case-sensitively; the file stores don't
// also adds records outside those groups, such as ones delegated to the user,
// by zone (also.zid) or by record (also.id).
function applyGidList(query, params, gids, also = {}) {
  if (!gids) return [query, params]
  const inList = (ids) => (ids.length > 0 ? ids.map(() => '?').join(', ') : 'NULL')
  const zids = also.zid ?? []
  const ids = also.id ?? []
  const alsoZones = zids.length ? ` OR nt_zone_id IN (${inList(zids)})` : ''
  const alsoRecords = ids.length ? ` OR nt_zone_record_id IN (${inList(ids)})` : ''
  return [
    `${query}${/\bWHERE\b/.test(query) ? ' AND' : ' WHERE'} (nt_zone_id IN (SELECT nt_zone_id FROM nt_zone WHERE nt_group_id IN (${inList(gids)}))${alsoZones}${alsoRecords})`,
    [...params, ...gids, ...zids, ...ids],
  ]
}

function applyZoneDeleted(query, params, zoneDeleted) {
  if (zoneDeleted === undefined) return [query, params]
  return [
    `${query}${/\bWHERE\b/.test(query) ? ' AND' : ' WHERE'} nt_zone_id IN (SELECT nt_zone_id FROM nt_zone WHERE deleted = ?)`,
    [...params, zoneDeleted ? 1 : 0],
  ]
}

function applyZoneRecordSearch(query, params, search) {
  const term = typeof search === 'string' ? search.trim().toLowerCase() : ''
  if (!term) return [query, params]
  const nextQuery = `${query}${/\bWHERE\b/.test(query) ? ' AND' : ' WHERE'} (LOWER(name) LIKE ? OR LOWER(address) LIKE ? OR LOWER(description) LIKE ?)`
  const wildcard = `%${term}%`
  return [nextQuery, [...params, wildcard, wildcard, wildcard]]
}

class ZoneRecordMySQL extends ZoneRecordBase {
  constructor() {
    super()
    this.mysql = Mysql
  }

  async create(args, options) {
    if (args.id !== undefined) {
      const g = [...(await this.get({ id: args.id })), ...(await this.get({ id: args.id, deleted: true }))]
      if (g.length > 0) return idConflict('zone record', args.id, options)
    }

    checkRecord(args.ttl === undefined ? { ...args, default: { ttl: 0 } } : args)
    checkStorable(args.type)

    const insert = Mysql.insert(`nt_zone_record`, mapToDbColumn(objectToDb(args), zrDbMap))
    if (args.deleted) return Mysql.execute(...insert)
    return editingZones([args.zid], async (tx) => {
      await assertFits(args, (owner, zone) => this.namedAt(args.zid, owner, zone))
      await assertUnique(args, await this.get({ zid: args.zid, type: args.type }))
      return tx.execute(...insert)
    })
  }

  async namedAt(zid, owner, zone) {
    const names = ownerSpellings(owner, zone)
    const rows = await Mysql.execute(
      `SELECT nt_zone_record_id AS id, name AS owner, type_id
        FROM nt_zone_record
        WHERE nt_zone_id = ? AND deleted = 0 AND LOWER(name) IN (${names.map(() => '?').join(', ')})`,
      [zid, ...names],
    )
    return rows.map(({ type_id: typeId, ...row }) => ({ ...row, type: RR.typeMap[typeId] }))
  }

  async get(args) {
    args = JSON.parse(JSON.stringify(args))
    if (args.deleted === undefined) args.deleted = false
    if (args.type !== undefined) {
      args.type_id = RR.typeMap[args.type]
      delete args.type
    }

    const { search, gid: gids, zone_deleted: zoneDeleted, also } = args
    delete args.search
    delete args.gid
    delete args.zone_deleted
    delete args.also

    const hasSort = args.sort_by !== undefined || args.sort_dir !== undefined
    const sortBy = sortByColumn[args.sort_by] ?? 'name'
    const sortDir = args.sort_dir === 'desc' ? 'DESC' : 'ASC'
    delete args.sort_by
    delete args.sort_dir

    const limit = Number.isInteger(args.limit) ? args.limit : undefined
    delete args.limit
    const offset = Number.isInteger(args.offset) ? Math.max(0, args.offset) : 0
    delete args.offset
    const sqlLimit = limit === undefined ? '' : ` LIMIT ${Math.max(1, limit)} OFFSET ${offset}`

    const [query, params] = Mysql.select(
      `SELECT nt_zone_record_id AS id
        , nt_zone_id AS zid
        , name
        , ttl
        , description
        , type_id
        , address
        , weight
        , priority
        , other
        , location
        , timestamp
        , deleted
      FROM nt_zone_record`,
      mapToDbColumn(args, zrDbMap),
    )

    let [finalQuery, finalParams] = applyZoneRecordSearch(
      ...applyZoneDeleted(...applyGidList(query, params, gids, also), zoneDeleted),
      search,
    )
    // Order only when sorting or paginating; the id tiebreak keeps LIMIT/OFFSET
    // pages stable when many records share an owner name.
    if (hasSort || limit !== undefined) {
      finalQuery += ` ORDER BY ${sortBy} ${sortDir}, nt_zone_record_id ASC`
    }

    const rows = await Mysql.execute(`${finalQuery}${sqlLimit}`, finalParams)

    for (const row of rows) {
      for (const b of boolFields) {
        row[b] = row[b] === 1
      }
      if (args.deleted === false) delete row.deleted
    }

    const zrObjects = dbToObject(rows)

    return zrObjects
  }

  async count(args = {}) {
    args = JSON.parse(JSON.stringify(args))
    if (args.deleted === undefined) args.deleted = false
    if (args.type !== undefined) {
      args.type_id = RR.typeMap[args.type]
      delete args.type
    }

    const { search, gid: gids, zone_deleted: zoneDeleted, also } = args
    for (const k of ['search', 'gid', 'zone_deleted', 'also', 'sort_by', 'sort_dir', 'limit', 'offset'])
      delete args[k]

    const [query, params] = Mysql.select(
      `SELECT COUNT(*) AS total FROM nt_zone_record`,
      mapToDbColumn(args, zrDbMap),
    )

    const [finalQuery, finalParams] = applyZoneRecordSearch(
      ...applyZoneDeleted(...applyGidList(query, params, gids, also), zoneDeleted),
      search,
    )
    const rows = await Mysql.execute(finalQuery, finalParams)
    return rows?.[0]?.total ?? 0
  }

  async put(args) {
    if (!args.id) return false
    const { id, ...changes } = args
    const [current] = [...(await this.get({ id })), ...(await this.get({ id, deleted: true }))]
    if (!current) return false

    const type = changes.type ?? current.type
    const target = mergeChanges(current, changes)
    await checkPut(current, target, changes)
    if (type !== current.type) checkStorable(type)
    const before = objectToDb(current)
    // Several fields can share a column, so pack the whole merged record.
    const after = objectToDb(target)
    if (type !== current.type) {
      for (const col of [
        'address',
        'weight',
        'priority',
        'other',
        ...Object.keys(getMap(current.type)),
        ...Object.keys(getMap(type)),
      ]) {
        if (after[col] === undefined) after[col] = col === 'address' ? '' : null
      }
    }

    // only changed columns, so concurrent edits of different columns both land;
    // a type change writes every rdata column, so none keeps the old type's rdata
    const rdataColumns =
      type === current.type
        ? new Set()
        : new Set([
            'type_id',
            'address',
            'weight',
            'priority',
            'other',
            ...Object.keys(getMap(current.type)),
            ...Object.keys(getMap(type)),
          ])
    const row = {}
    for (const [col, value] of Object.entries(after)) {
      if (value === undefined || !columns.has(col)) continue
      if (rdataColumns.has(col) || JSON.stringify(value) !== JSON.stringify(before[col])) row[col] = value
    }
    if (Object.keys(row).length === 0) return false

    // A type change in between would leave this rdata on the wrong type, so the
    // update only applies to the type it was merged against.
    const known = before.type_id !== undefined
    const [sql, params] = Mysql.update(
      `nt_zone_record`,
      known ? `nt_zone_record_id=? AND type_id=?` : `nt_zone_record_id=?`,
      mapToDbColumn(row, zrDbMap),
    )
    const update = async (db) => {
      const r = await db.execute(sql, known ? [...params, id, before.type_id] : [...params, id])
      if (r.affectedRows === 0) {
        const [still] = await db.execute('SELECT 1 FROM nt_zone_record WHERE nt_zone_record_id=?', [id])
        if (!still) return false
        throw new StoreConflictError('zone record', id, `zone record ${id} changed during the update`)
      }
      return r.changedRows === 1
    }

    return editingZones([current.zid, target.zid], async (tx) => {
      if (takesNewIdentity(current, target)) {
        await assertFits(target, (owner, zone) => this.namedAt(target.zid, owner, zone))
        await assertUnique(target, await this.get({ zid: target.zid, type: target.type }))
      }
      return update(tx)
    })
  }

  async delete(args) {
    const [row] = await Mysql.execute(
      'SELECT nt_zone_id AS zid FROM nt_zone_record WHERE nt_zone_record_id = ?',
      [args.id],
    )
    if (!row) return false
    const update = Mysql.update(
      `nt_zone_record`,
      { nt_zone_record_id: args.id },
      { deleted: args.deleted ?? 1 },
    )
    return editingZones([row.zid], async (tx) => (await tx.execute(...update)).changedRows === 1)
  }

  async destroy({ id, zid }) {
    if (id === undefined && zid === undefined) throw new Error('destroy() needs one of id, zid')
    const where = {}
    if (id !== undefined) where.nt_zone_record_id = id
    if (zid !== undefined) where.nt_zone_id = zid
    const r = await Mysql.execute(...Mysql.delete(`nt_zone_record`, where))
    return r.affectedRows > 0
  }

  disconnect() {
    return this.mysql?.disconnect()
  }
}

export default ZoneRecordMySQL

function dbToObject(rows) {
  rows = JSON.parse(JSON.stringify(rows))

  for (const row of rows) {
    row.owner = row.name
    delete row.name

    row.type = RR.typeMap[row.type_id]
    delete row.type_id

    const map = getMap(row.type)
    if (map) unApplyMap(row, map)
    // a NULL column read into an RR field means the field is absent
    for (const key of Object.keys(row)) if (row[key] === null) delete row[key]

    if ([null, ''].includes(row.description)) delete row.description
    if ([null, '', '0'].includes(row.other)) delete row.other
    if ([null, ''].includes(row.location)) delete row.location
    // Legacy/zero DATETIMEs come back from mysql2 as null or malformed strings
    // (e.g. "undefined 00:00:00"); drop anything that isn't a real date.
    if (row.timestamp == null || Number.isNaN(Date.parse(row.timestamp))) delete row.timestamp

    if (row.weight === null) {
      delete row.weight
    } else if (row.weight === 0 && !keepZeroWeightFor.has(row.type)) {
      delete row.weight
    }

    if (row.priority === null) {
      delete row.priority
    } else if (row.priority === 0 && !keepZeroPriorityFor.has(row.type)) {
      delete row.priority
    }
  }

  return rows
}

// map of NicTool 2.0 fields to RR field names
