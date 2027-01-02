/**
 * Register extensions before route tests run, so that getValidObjectTypes()
 * returns the correct types (matching the production setup in src/extensions.ts).
 */
import crmExtension from '@maskin/ext-crm/server'
import decisionsExtension from '@maskin/ext-decisions/server'
import knowledgeExtension from '@maskin/ext-knowledge/server'
import targetsExtension from '@maskin/ext-targets/server'
import workExtension from '@maskin/ext-work/server'
import { registerModule } from '@maskin/module-sdk'

registerModule(workExtension)
registerModule(knowledgeExtension)
registerModule(crmExtension)
registerModule(targetsExtension)
registerModule(decisionsExtension)
