import crmExtension from '@maskin/ext-crm/server'
import decisionsExtension from '@maskin/ext-decisions/server'
import knowledgeExtension from '@maskin/ext-knowledge/server'
import notetakerExtension from '@maskin/ext-notetaker/server'
import targetsExtension from '@maskin/ext-targets/server'
import workExtension from '@maskin/ext-work/server'
import { registerModule } from '@maskin/module-sdk'

// Register all extensions — this is the single source of truth for which
// extensions are available in the platform. Each extension's object types,
// routes, and MCP tools become accessible through the module registry.
registerModule(workExtension)
registerModule(knowledgeExtension)
registerModule(notetakerExtension)
registerModule(crmExtension)
registerModule(targetsExtension)
registerModule(decisionsExtension)
