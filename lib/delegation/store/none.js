import DelegationBase from './base.js'

// Delegation is kept only on MySQL, where NicTool 2 reads it.
class DelegationRepoNone extends DelegationBase {
  async toGroup() {
    return { zones: new Map(), records: new Map() }
  }
}

export default DelegationRepoNone
