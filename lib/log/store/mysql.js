import Mysql from '../../mysql.js'

import LogBase from './base.js'

class LogRepoMysql extends LogBase {
  async insert(table, row) {
    return Mysql.execute(...Mysql.insert(`nt_${table}`, row))
  }

  async find(table, where = {}) {
    const [query, params] = Mysql.select(`SELECT * FROM nt_${table}`, where)
    return Mysql.execute(`${query} ORDER BY nt_${table}_id`, params)
  }
}

export default LogRepoMysql
