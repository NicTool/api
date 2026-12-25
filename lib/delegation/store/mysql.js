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

  async create({ gid, oid, type, delegated_by_id, delegated_by_name, ...perms }, { from } = {}) {
    await this.#locked({ oid, type }, async (tx) => {
      const existing = await tx.execute(`SELECT 1 FROM nt_delegate WHERE ${KEY}`, [gid, oid, type])
      if (existing.length > 0) {
        throw new StoreConflictError(
          'delegation',
          undefined,
          `${type} ${oid} is already delegated to group ${gid}`,
        )
      }
      // re-read under the lock, so a source removed or lowered meanwhile is honored
      let source
      if (from !== undefined) {
        ;[source] = await tx.execute(`SELECT ${PERM_FIELDS.join(', ')} FROM nt_delegate WHERE ${KEY}`, [
          from,
          oid,
          type,
        ])
        if (!source) {
          throw new StoreConflictError(
            'delegation',
            undefined,
            `${type} ${oid} is no longer delegated to group ${from}`,
          )
        }
      }
      const row = {
        nt_group_id: gid,
        nt_object_id: oid,
        nt_object_type: type,
        delegated_by_id,
        delegated_by_name,
        ...Object.fromEntries(
          PERM_FIELDS.map((field) => [field, perms[field] && (!source || source[field]) ? 1 : 0]),
        ),
      }
      await tx.execute(...Mysql.insert('nt_delegate', row))
    })
  }

  async put(key, perms, onward = async () => []) {
    const fields = PERM_FIELDS.filter((field) => perms[field] !== undefined)
    const lowered = fields.filter((field) => !perms[field])
    return this.#locked(key, async (tx) => {
      await this.#update(tx, key, fields, perms)
      const affected = lowered.length
        ? (await onward()).filter((row) => lowered.some((field) => row[field]))
        : []
      for (const row of affected) await this.#update(tx, row, lowered, perms)
      return affected
    })
  }

  async delete(key, onward = async () => []) {
    return this.#locked(key, async (tx) => {
      await tx.execute(`DELETE FROM nt_delegate WHERE ${KEY}`, keyOf(key))
      const affected = await onward()
      for (const row of affected) await tx.execute(`DELETE FROM nt_delegate WHERE ${KEY}`, keyOf(row))
      return affected
    })
  }

  async #update(tx, key, fields, perms) {
    if (fields.length === 0) return
    await tx.execute(
      `UPDATE nt_delegate SET ${fields.map((field) => `${field} = ?`).join(', ')} WHERE ${KEY}`,
      [...fields.map((field) => (perms[field] ? 1 : 0)), ...keyOf(key)],
    )
  }

  // nt_delegate has no unique key, and a cascade must see every row passed on,
  // so each change to an object's delegations holds the object's lock; the lock
  // goes with the connection when the transaction ends
  async #locked({ oid, type }, fn) {
    return Mysql.transaction(async (tx) => {
      const [lock] = await tx.execute('SELECT GET_LOCK(?, 10) AS acquired', [`ntd:${type}:${oid}`])
      if (lock.acquired !== 1) throw new Error(`couldn't lock the delegations of ${type} ${oid}`)
      return fn(tx)
    })
  }
}

export default DelegationRepoMysql
