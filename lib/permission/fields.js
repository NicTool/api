export const permFields = [
  'group_write',
  'group_create',
  'group_delete',

  'zone_write',
  'zone_create',
  'zone_delegate',
  'zone_delete',

  'zonerecord_write',
  'zonerecord_create',
  'zonerecord_delegate',
  'zonerecord_delete',

  'user_write',
  'user_create',
  'user_delete',

  'nameserver_write',
  'nameserver_create',
  'nameserver_delete',

  'self_write',
]

/** Moves the flat permission fields out of args, returning those supplied. */
export function takePermFields(args) {
  const taken = {}
  for (const field of permFields) {
    if (args[field] !== undefined) taken[field] = args[field]
    delete args[field]
  }
  return taken
}

/** zone_write: true → zone: { write: true }, over a copy of permissions. */
export function withPermFields(permissions, fields) {
  const next = structuredClone(permissions)
  for (const [field, value] of Object.entries(fields)) {
    if (field === 'self_write') {
      next.self_write = value
      continue
    }
    const [resource, action] = field.split('_')
    next[resource] = { ...next[resource], [action]: value }
  }
  return next
}

export function holds(permissions, field) {
  if (field === 'self_write') return permissions?.self_write === true
  const [resource, action] = field.split('_')
  return permissions?.[resource]?.[action] === true
}
