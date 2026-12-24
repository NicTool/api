import Config from './config.js'
import Group from './group/index.js'
import User from './user/index.js'
import { permFields } from './permission/fields.js'
import { StoreConflictError } from './store/error.js'

// A deleted user still counts: an install whose users were all deleted is in
// use, and reopening setup there would hand it to whoever asks first.
export async function needed() {
  const [live, deleted] = await Promise.all([User.count(), User.count({ deleted: true })])
  return live + deleted === 0
}

let previous = Promise.resolve()

// Serialized, so two requests racing on an empty store can't both pass needed().
export function createAdmin(account) {
  const current = previous.then(() => create(account))
  previous = current.catch(() => {})
  return current
}

async function create({ username, email, password }) {
  if (!(await needed())) {
    throw new StoreConflictError('user', null, 'setup is done: users already exist')
  }

  let [group] = await Group.get({ parent_gid: 0 })
  if (!group) {
    const { group: name = 'NicTool' } = await Config.get('http')
    const all = Object.fromEntries(permFields.map((field) => [field, true]))
    group = { id: await Group.create({ name, parent_gid: 0, ...all }), name }
  }

  const id = await User.create({ gid: group.id, username, email, password, is_admin: true })
  return { user: { id, username }, group: { id: group.id, name: group.name } }
}
