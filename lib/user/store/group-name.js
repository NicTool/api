import { createHash } from 'node:crypto'

import { usernameConflict } from './base.js'

// Apart from mysql.js so the group store can use these without loading the user
// store: Node 26.14+ hands an import() of a module still in its top-level await
// an uninitialized namespace.

// GET_LOCK serialises writers of one username@groupname, which a transaction can't.
// MySQL compares names without trailing spaces, so the lock key drops them too.
export async function lockGroupName(tx, name) {
  let end = name.length
  while (end > 0 && name[end - 1] === ' ') end--
  const key = `ntg:${createHash('sha256').update(name.slice(0, end)).digest('hex').slice(0, 60)}`
  const [lock] = await tx.execute('SELECT GET_LOCK(?, 10) AS acquired', [key])
  if (lock.acquired !== 1) throw new Error(`could not lock group name ${name}`)
}

// a group taking a name must not bring a username that name's other groups hold
export async function assertGroupNameAvailable(tx, gid, name) {
  await lockGroupName(tx, name)
  const [clash] = await tx.execute(
    `SELECT u.username FROM nt_user u
      JOIN nt_user o ON o.username = u.username AND o.deleted = 0 AND o.nt_user_id <> u.nt_user_id
      JOIN nt_group g ON g.nt_group_id = o.nt_group_id
      WHERE u.nt_group_id = ? AND u.deleted = 0 AND (g.nt_group_id = ? OR (g.deleted = 0 AND g.name = ?))
      LIMIT 1`,
    [gid, gid, name],
  )
  if (clash) throw usernameConflict(clash.username, name)
}
