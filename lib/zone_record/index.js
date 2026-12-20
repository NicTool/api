import { storeType } from '../config.js'
import { withCanonicalNames } from './store/base.js'

const type = storeType()

let RepoClass
switch (type) {
  case 'json':
  case 'toml':
    RepoClass = (await import('./store/file.js')).default
    break
  case 'mysql':
    RepoClass = (await import('./store/mysql.js')).default
    break
  default:
    throw new Error(`zone_record: no store implementation for type "${type}"`)
}

class ZoneRecord extends RepoClass {
  async create(args, options) {
    return super.create(withCanonicalNames(args), options)
  }
}

export default new ZoneRecord()
