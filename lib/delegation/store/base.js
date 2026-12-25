export const PERM_FIELDS = [
  'perm_write',
  'perm_delete',
  'perm_delegate',
  'zone_perm_add_records',
  'zone_perm_delete_records',
]

/**
 * NicTool 2's nt_delegate: a zone or zone record handed to a group outside
 * the owner's tree, with what that group may do to it. A delegation is keyed
 * by { gid, oid, type }: the receiving group, the object and its type.
 *
 * Store contract:
 *   kept → whether this store holds delegations at all
 *   toGroup(gid) → { zones: Map(zid → perms), records: Map(zrid → perms & zid) }
 *   get({ gid, oid, type }) → [{ gid, group_name, oid, type, delegated_by_id, delegated_by_name, ...perms }]
 *   create({ gid, oid, type, delegated_by_id, delegated_by_name, ...perms }, { from }), or
 *     StoreConflictError; from is the group whose delegation this passes on, which caps it
 *   put(key, perms, onward) → the rows onward() gave that had a lowered perm, now lowered too
 *   delete(key, onward) → the rows onward() gave, now deleted too
 * where onward() lists the delegations passed on from key, read while no other
 * change to the object's delegations can run
 * where perms holds PERM_FIELDS as booleans
 */
class DelegationBase {
  get kept() {
    return true
  }

  async toGroup() {
    throw new Error('toGroup() not implemented by this store')
  }

  async get() {
    throw new Error('get() not implemented by this store')
  }

  async create() {
    throw new Error('create() not implemented by this store')
  }

  async put() {
    throw new Error('put() not implemented by this store')
  }

  async delete() {
    throw new Error('delete() not implemented by this store')
  }
}

export function permsOf(row) {
  return Object.fromEntries(PERM_FIELDS.map((field) => [field, Boolean(row[field])]))
}

export default DelegationBase
