import { makeDb } from './client.ts';

const db = makeDb(process.env['DATABASE_URL']!);

const WORKSPACE_ID = '018f2c00-0000-7000-8000-000000000001';
const IG_ACCOUNT_ID = '018f2c00-0000-7000-8000-0000000000a1';
const FB_ACCOUNT_ID = '018f2c00-0000-7000-8000-0000000000a2';
const IG_POST_ID = '018f2c00-0000-7000-8000-0000000000b1';
const FB_POST_ID = '018f2c00-0000-7000-8000-0000000000b2';

await db.insertInto('workspace')
  .values({ id: WORKSPACE_ID, name: 'Demo Workspace' })
  .onConflict((oc) => oc.column('id').doNothing())
  .execute();

await db.insertInto('connected_account').values([
  {
    id: IG_ACCOUNT_ID, workspace_id: WORKSPACE_ID, platform: 'instagram',
    platform_account_id: '17841409999999999', display_name: 'ourbrand',
    granted_scopes: ['instagram_basic', 'instagram_manage_comments'],
  },
  {
    id: FB_ACCOUNT_ID, workspace_id: WORKSPACE_ID, platform: 'facebook',
    platform_account_id: '10159999999999999', display_name: 'Our Brand',
    granted_scopes: ['pages_read_engagement', 'pages_manage_engagement'],
  },
]).onConflict((oc) => oc.column('id').doNothing()).execute();

await db.insertInto('post').values([
  {
    id: IG_POST_ID, workspace_id: WORKSPACE_ID, connected_account_id: IG_ACCOUNT_ID,
    platform: 'instagram', platform_post_id: '17841400000000000',
    published_at: new Date(Date.now() - 30 * 60 * 1000),
  },
  {
    id: FB_POST_ID, workspace_id: WORKSPACE_ID, connected_account_id: FB_ACCOUNT_ID,
    platform: 'facebook', platform_post_id: '1234567890123456',
    published_at: new Date(Date.now() - 90 * 60 * 1000),
  },
]).onConflict((oc) => oc.column('id').doNothing()).execute();

console.log(`seeded workspace ${WORKSPACE_ID}`);
console.log(`  instagram post ${IG_POST_ID}`);
console.log(`  facebook  post ${FB_POST_ID}`);

await db.destroy();
