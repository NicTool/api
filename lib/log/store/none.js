import LogBase from './base.js'

// History is kept only on MySQL, where NicTool 2 reads it.
class LogRepoNone extends LogBase {
  async zone() {}

  async zoneRecord() {}

  async find() {
    return []
  }
}

export default LogRepoNone
