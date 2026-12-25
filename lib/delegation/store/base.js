export const PERM_FIELDS = [
  'perm_write',
  'perm_delete',
  'perm_delegate',
  'zone_perm_add_records',
  'zone_perm_delete_records',
]

/**
 * NicTool 2's nt_delegate: a zone or zone record handed to a group outside
 * the owner's tree, with what that group may do to it.
 *
 * Store contract:
 *   toGroup(gid) → { zones: Map(zid → perms), records: Map(zrid → perms & zid) }
 *     where perms holds PERM_FIELDS as booleans
 */
class DelegationBase {
  async toGroup() {
    throw new Error('toGroup() not implemented by this store')
  }
}

export function permsOf(row) {
  return Object.fromEntries(PERM_FIELDS.map((field) => [field, Boolean(row[field])]))
}

export default DelegationBase
