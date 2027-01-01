type WorkerVariables = Partial<
  Record<
    | 'PUBLIC_BASE_URL'
    | 'SETUP_CODE'
    | 'VAULT_KEY_ID'
    | 'VAULT_MASTER_KEY'
    | 'VAULT_PREVIOUS_KEYS'
    | 'VAULT_MASTER_KEY_FILE'
    | 'GOOGLE_CLIENT_ID'
    | 'GOOGLE_CLIENT_SECRET'
    | 'GOOGLE_CLOUD_PROJECT'
    | 'GDRIVE_MCP_URL'
    | 'NOTION_MCP_URL'
    | 'APPROVAL_TTL_SECONDS'
    | 'SCOPEMCP_DEBUG_PROTOCOL',
    string
  >
>;

interface Env extends WorkerVariables {}
