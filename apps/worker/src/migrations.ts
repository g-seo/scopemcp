import m0000 from '../../../packages/core/drizzle/0000_init.sql';
import m0001 from '../../../packages/core/drizzle/0001_oauth_authorization_codes.sql';
import m0002 from '../../../packages/core/drizzle/0002_upstream_oauth_states.sql';
import m0003 from '../../../packages/core/drizzle/0003_persistent_session_state.sql';
import m0004 from '../../../packages/core/drizzle/0004_notion_owner_sign_in.sql';
import m0005 from '../../../packages/core/drizzle/0005_onboarding_milestones.sql';
import m0006 from '../../../packages/core/drizzle/0006_instance_origin.sql';
import journal from '../../../packages/core/drizzle/meta/_journal.json' with { type: 'json' };

export const migrations = {
  journal,
  migrations: { m0000, m0001, m0002, m0003, m0004, m0005, m0006 },
};
