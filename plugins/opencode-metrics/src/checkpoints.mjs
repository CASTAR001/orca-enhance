import { createCheckpoints as createStore } from '../../../lib/metrics-core/checkpoints.mjs'
import { modelReferences } from '../../../session-metrics/src/metrics.js'

export const createCheckpoints = storage => createStore(storage, { prefix: 'opencode.usage.v1.', modelReferences })
