import * as RR from '@nictool/dns-resource-record'
import { getMap, unApplyMap } from '@nictool/dns-resource-record'

import Mysql from '../../mysql.js'

import LogBase from './base.js'

const actor = (table) => `LEFT JOIN nt_user u ON u.nt_user_id = ${table}.nt_user_id`

const LISTS = {
  global: {
    // The object's group as well as the actor's: a user moved to another group
    // takes their past changes along, and they belong to the group they changed.
    from: `nt_user_global_log l ${actor('l')} LEFT JOIN nt_group g ON g.nt_group_id = u.nt_group_id
      LEFT JOIN nt_zone oz ON l.object = 'zone' AND oz.nt_zone_id = l.object_id
      LEFT JOIN nt_zone_record orec ON l.object = 'zone_record' AND orec.nt_zone_record_id = l.object_id
      LEFT JOIN nt_zone orz ON orz.nt_zone_id = orec.nt_zone_id
      LEFT JOIN nt_group og ON l.object = 'group' AND og.nt_group_id = l.object_id
      LEFT JOIN nt_user ou ON l.object = 'user' AND ou.nt_user_id = l.object_id
      LEFT JOIN nt_nameserver ons ON l.object = 'nameserver' AND ons.nt_nameserver_id = l.object_id`,
    id: 'l.nt_user_global_log_id',
    columns: `l.nt_user_global_log_id AS id, l.nt_user_id AS uid, u.username AS user, l.timestamp,
      l.action, l.object, l.object_id, l.target, l.target_id, l.target_name, l.title,
      l.description, u.nt_group_id AS gid, g.name AS group_name`,
    gid: 'u.nt_group_id',
    objectGid: `COALESCE(oz.nt_group_id, orz.nt_group_id, og.nt_group_id, ou.nt_group_id, ons.nt_group_id)`,
    uid: 'l.nt_user_id',
    search: ['l.title', 'l.description', 'l.target_name', 'u.username'],
    sort: {
      timestamp: 'l.timestamp',
      user: 'u.username',
      action: 'l.action',
      object: 'l.object',
      title: 'l.title',
      description: 'l.description',
      group_name: 'g.name',
    },
  },
  zone: {
    from: `nt_zone_log z ${actor('z')} LEFT JOIN nt_group g ON g.nt_group_id = z.nt_group_id`,
    id: 'z.nt_zone_log_id',
    columns: `z.nt_zone_log_id AS id, z.nt_user_id AS uid, u.username AS user, z.timestamp,
      z.action, z.nt_zone_id AS zid, z.zone, z.mailaddr, z.description, z.serial, z.refresh,
      z.retry, z.expire, z.minimum, z.ttl, z.nt_group_id AS gid, g.name AS group_name`,
    gid: 'z.nt_group_id',
    search: ['z.zone', 'z.description', 'u.username'],
    sort: {
      timestamp: 'z.timestamp',
      user: 'u.username',
      action: 'z.action',
      zone: 'z.zone',
      ttl: 'z.ttl',
      description: 'z.description',
      group_name: 'g.name',
    },
  },
  zone_record: {
    from: `nt_zone_record_log r ${actor('r')}`,
    id: 'r.nt_zone_record_log_id',
    columns: `r.nt_zone_record_log_id AS id, r.nt_user_id AS uid, u.username AS user, r.timestamp,
      r.action, r.nt_zone_record_id AS zrid, r.nt_zone_id AS zid, r.name, r.ttl, r.description,
      r.type_id, r.address, r.weight, r.priority, r.other`,
    zid: 'r.nt_zone_id',
    zrid: 'r.nt_zone_record_id',
    search: ['r.name', 'r.address', 'r.description', 'u.username'],
    sort: {
      timestamp: 'r.timestamp',
      user: 'u.username',
      action: 'r.action',
      owner: 'r.name',
      type: 'r.type_id',
      address: 'r.address',
      ttl: 'r.ttl',
      weight: 'r.weight',
      description: 'r.description',
    },
  },
}

const likeEscaped = (text) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/** A record log row in the API's names: owner, and the type's own fields. */
function recordEntry({ name, type_id, ...row }) {
  const entry = { ...row, owner: name, type: RR.typeMap[type_id] }
  const map = getMap(entry.type)
  if (map) unApplyMap(entry, map)
  for (const key of Object.keys(entry)) if (entry[key] === null) delete entry[key]
  return entry
}

class LogRepoMysql extends LogBase {
  get kept() {
    return true
  }

  async insert(table, row) {
    return Mysql.execute(...Mysql.insert(`nt_${table}`, row))
  }

  async nameserverTypeId(type) {
    const [row] = await Mysql.execute('SELECT id FROM nt_nameserver_export_type WHERE name = ?', [type])
    return row?.id
  }

  async list(
    kind,
    { gids, uid, zid, zrid, zrids, search, exact_match, limit = 100, offset = 0, sort_by, sort_dir },
  ) {
    const list = LISTS[kind]
    const where = []
    const params = []
    for (const [column, values] of [
      [list.gid, gids],
      [list.objectGid, gids],
      [list.zrid, zrids],
    ]) {
      if (!column || values === undefined) continue
      if (!values.length) return { log: [], total: 0 }
      where.push(`${column} IN (${values.map(() => '?').join(',')})`)
      params.push(...values)
    }
    for (const [column, value] of [
      [list.uid, uid],
      [list.zid, zid],
      [list.zrid, zrid],
    ]) {
      if (column && value !== undefined) {
        where.push(`${column} = ?`)
        params.push(value)
      }
    }
    if (search) {
      const test = exact_match ? '= ?' : "LIKE ? ESCAPE '\\\\'"
      where.push(`(${list.search.map((column) => `${column} ${test}`).join(' OR ')})`)
      params.push(...list.search.map(() => (exact_match ? search : likeEscaped(search))))
    }

    const filter = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const dir = sort_dir === 'asc' ? 'ASC' : 'DESC'
    const order = `${list.sort[sort_by] ?? list.sort.timestamp} ${dir}, ${list.id} ${dir}`
    const [rows, [{ total }]] = await Promise.all([
      Mysql.execute(
        `SELECT ${list.columns} FROM ${list.from}${filter} ORDER BY ${order} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`,
        params,
      ),
      Mysql.execute(`SELECT COUNT(*) AS total FROM ${list.from}${filter}`, params),
    ])
    return { log: kind === 'zone_record' ? rows.map(recordEntry) : rows, total }
  }

  async find(table, where = {}) {
    const [query, params] = Mysql.select(`SELECT * FROM nt_${table}`, where)
    return Mysql.execute(`${query} ORDER BY nt_${table}_id`, params)
  }
}

export default LogRepoMysql
