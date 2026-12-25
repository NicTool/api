import FileStore, { claimId } from '../../store/file.js'

import LogBase from './base.js'

class LogRepoFile extends LogBase {
  async insert(table, row) {
    return new FileStore(table).mutate(table, (rows, data) => {
      const id = claimId(rows, data)
      rows.push({ id, ...row })
      return id
    })
  }

  async find(table, where = {}) {
    const rows = await new FileStore(table).load(table)
    return rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value))
  }
}

export default LogRepoFile
