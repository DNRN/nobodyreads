import { initDb, getRawClient } from "../src/shared/db.js";
import {
  addSiteTemplateRevision,
  getSiteTemplate,
  setCurrentSiteTemplateRevision,
} from "../src/shared/site-bundle.js";
import { DEFAULT_TENANT_ID } from "../src/shared/types.js";

const TENANT_ID = process.env.TENANT_ID ?? DEFAULT_TENANT_ID;

const db = await initDb();

const template = await getSiteTemplate(db, TENANT_ID);
if (template) {
  // A new revision is a draft until it is published.
  const revisionId = await addSiteTemplateRevision(db, { ...template, customJs: "" }, TENANT_ID);
  await setCurrentSiteTemplateRevision(db, revisionId, TENANT_ID);
  console.log(`Cleared custom JS from template for tenant ${TENANT_ID}.`);
} else {
  console.log(`No template found for tenant ${TENANT_ID}.`);
}

getRawClient().close();
