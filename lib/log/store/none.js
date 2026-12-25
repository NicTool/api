import LogBase from './base.js'

// History is kept only on MySQL, where NicTool 2 reads it.
class LogRepoNone extends LogBase {
  get kept() {
    return false
  }

  async zone() {}

  async zoneRecord() {}

  async group() {}

  async user() {}

  async nameserver() {}

  async delegation() {}

  async find() {
    return []
  }
}

export default LogRepoNone
