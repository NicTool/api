import { StoreConflictError } from '../../store/error.js'

/**
 * Nameserver store base class – pure attributes and business logic.
 *
 * Has zero knowledge of how nameservers are persisted. All nameserver repository classes
 * must extend this class and implement the repo contract methods.
 *
 * Repo contract:
 *   get(args)              → object[]
 *   create(args, options)  → number  (zoneId)
 *   put(args)              → boolean
 *   delete(args)           → boolean  (refuses while a live zone lists it)
 *   destroy(args)          → boolean  (hard delete, unreachable over HTTP: no in-use check)
 */
class NameserverBase {
  constructor(args = {}) {
    this.debug = args?.debug ?? false
  }

  // -------------------------------------------------------------------------
  // Repo contract – subclasses must implement these
  // -------------------------------------------------------------------------

  async get(_args) {
    throw new Error('get() not implemented by this repo')
  }

  async create(_args, _options) {
    throw new Error('create() not implemented by this repo')
  }

  async put(_args) {
    throw new Error('put() not implemented by this repo')
  }

  async delete(_args) {
    throw new Error('delete() not implemented by this repo')
  }

  async destroy(_args) {
    throw new Error('destroy() not implemented by this repo')
  }

  disconnect() {
    // noop, for repos that need to clean up resources
  }
}

export default NameserverBase

export function nameserverInUse(id) {
  return new StoreConflictError('nameserver', id, `nameserver ${id} still serves a live zone`)
}
