import { VersionGraph } from '@start9labs/start-sdk'
import { current } from './current'
import { v2_0_0_0 } from './v2.0.0.0'

export const versionGraph = VersionGraph.of({
  current,
  other: [v2_0_0_0],
})
