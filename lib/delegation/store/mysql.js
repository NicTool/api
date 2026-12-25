import Mysql from '../../mysql.js'
import { StoreConflictError } from '../../store/error.js'

import DelegationBase, { PERM_FIELDS, permsOf } from './base.js'

const columns = PERM_FIELDS.map((field) => `d.${field}`).join(', ')
const KEY = 'nt_group_id = ? AND nt_object_id = ? AND nt_object_type = ? AND deleted = 0'
const keyOf = ({ gid, oid, type }) => [gid, oid, type]

class DelegationRepoMysql extends DelegationBase {
  async toGroup(gid) {
    const zones = await Mysql.execute(
      `SELECT d.nt_object_id AS zid, ${columns} FROM nt_delegate d
        WHERE d.nt_group_id = ? AND d.nt_object_type = 'ZONE' AND d.deleted = 0`,
      [gid],
    )
    const records = await Mysql.execute(
      `SELECT d.nt_object_id AS id, r.nt_zone_id AS zid, ${columns} FROM nt_delegate d
        JOIN nt_zone_record r ON r.nt_zone_record_id = d.nt_object_id
        WHERE d.nt_group_id = ? AND d.nt_object_type = 'ZONERECORD' AND d.deleted = 0`,
      [gid],
    )
    return {
      zones: new Map(zones.map((row) => [row.zid, permsOf(row)])),
      records: new Map(records.map((row) => [row.id, { ...permsOf(row), zid: row.zid }])),
    }
  }

  async get({ gid, oid, type } = {}) {
    const where = ['d.deleted = 0']
    const params = []
    for (const [column, value] of [
      ['d.nt_group_id', gid],
      ['d.nt_object_id', oid],
      ['d.nt_object_type', type],
    ]) {
      if (value === undefined) continue
      where.push(`${column} = ?`)
      params.push(value)
    }
    const rows = await Mysql.execute(
      `SELECT d.nt_group_id AS gid, g.name AS group_name, d.nt_object_id AS oid,
          d.nt_object_type AS type, d.delegated_by_id, d.delegated_by_name, ${columns}
        FROM nt_delegate d JOIN nt_group g ON g.nt_group_id = d.nt_group_id
        WHERE ${where.join(' AND ')}
        ORDER BY d.nt_object_type, d.nt_object_id, d.nt_group_id`,
      params,
    )
    return rows.map((row) => ({ ...row, ...permsOf(row) }))
  }

  async create({ gid, oid, type, delegated_by_id, delegated_by_name, ...perms }) {
    const row = {
      nt_group_id: gid,
      nt_object_id: oid,
      nt_object_type: type,
      delegated_by_id,
      delegated_by_name,
      ...Object.fromEntries(PERM_FIELDS.map((field) => [field, perms[field] ? 1 : 0])),
    }
    // nt_delegate has no unique key, so the check and the insert must not
    // interleave; the lock goes with the connection when the transaction ends
    await Mysql.transaction(async (tx) => {
      const [lock] = await tx.execute('SELECT GET_LOCK(?, 10) AS acquired', [`ntd:${type}:${oid}:${gid}`])
      if (lock.acquired !== 1)
        throw new Error(`couldn't lock the delegation of ${type} ${oid} to group ${gid}`)
      const existing = await tx.execute(`SELECT 1 FROM nt_delegate WHERE ${KEY}`, keyOf({ gid, oid, type }))
      if (existing.length > 0) {
        throw new StoreConflictError(
          'delegation',
          undefined,
          `${type} ${oid} is already delegated to group ${gid}`,
        )
      }
      await tx.execute(...Mysql.insert('nt_delegate', row))
    })
  }

  async put(key, perms) {
    const fields = PERM_FIELDS.filter((field) => perms[field] !== undefined)
    if (fields.length === 0) return (await this.get(key)).length > 0
    const r = await Mysql.execute(
      `UPDATE nt_delegate SET ${fields.map((field) => `${field} = ?`).join(', ')} WHERE ${KEY}`,
      [...fields.map((field) => (perms[field] ? 1 : 0)), ...keyOf(key)],
    )
    return r.affectedRows === 1
  }

  async delete(key) {
    const r = await Mysql.execute(`DELETE FROM nt_delegate WHERE ${KEY}`, keyOf(key))
    return r.affectedRows > 0
  }
}

export default DelegationRepoMysql
