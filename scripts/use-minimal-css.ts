import { initDb, getRawClient } from "../src/shared/db.js";
import { DEFAULT_TEMPLATE } from "../src/template/defaults.js";
import { addSiteTemplateRevision, setCurrentSiteTemplateRevision } from "../src/shared/site-bundle.js";
import { DEFAULT_TENANT_ID } from "../src/shared/types.js";

const db = await initDb();
const client = getRawClient();

const { rows } = await client.execute(
  "SELECT tenant_id FROM site_template UNION SELECT tenant_id FROM site_template_revision",
);
const tenantIds = rows.length > 0 ? rows.map((row) => String(row.tenant_id)) : [DEFAULT_TENANT_ID];

for (const tenantId of tenantIds) {
  // A new revision is a draft until it is published.
  const revisionId = await addSiteTemplateRevision(db, DEFAULT_TEMPLATE, tenantId);
  await setCurrentSiteTemplateRevision(db, revisionId, tenantId);
  console.log(`Applied default template to tenant ${tenantId}`);
}

client.close();
