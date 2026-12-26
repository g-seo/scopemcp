# AGENTS.md

Instructions for coding agents and contributors working in this repository.

## Decisions

These security decisions are approved. Do not weaken them without a new, explicit decision.

### 1. Audit target IDs need upstream evidence, not a regex (#29)

`writeAuditLog` must never decide that a non-UUID target, such as a Google Drive ID, is a real
resource ID by its shape or length alone. A random bearer token and a Drive ID can both match
`^[A-Za-z0-9_-]{10,128}$`, so syntax proves nothing.

- UUIDs stay verbatim and null targets stay null.
- A non-UUID target is stored verbatim only when the caller passes `targetIdVerified: true`
  backed by evidence: on a live `ALLOW`, `runAdapterTool` requires that a successful upstream
  response named that exact ID during the same call; on `REVOKED`, the server requires live
  upstream metadata (`get_file_metadata`) confirming the ID while the adapter is configured and
  active.
- Even when verified, known token formats are never stored verbatim (the `root` alias, `scp_`,
  `smcp_at_`/`smcp_rt_`/`smcp_cs_`, `ya29`, `1//`, JWTs and base64url-encoded JSON segments, long
  hexadecimal strings), nor are IDs shorter than 10 characters.
- Everything else (`PENDING`, `DENY`, `APPROVED`, unverifiable or pre-existing targets) is hashed
  as `<adapterId>:sha256:<16hex>`.

### 2. Drive IDs are case-sensitive and `root` is never a rule (#29, #30)

Never lowercase a non-UUID `resourceId`, and never store the literal `root` alias as a Google
Drive scope rule.

- Google Drive IDs are case-sensitive: `AbC` and `abc` are different resources. Only Notion IDs
  (UUIDs) are normalized to lowercase.
- `root` is an alias for the current account's My Drive, not a stable resource. Rule parsing
  rejects it. Only `browseScope` may resolve `root` (and My Drive URLs) to the concrete folder ID
  returned by live upstream metadata, and that concrete ID is what a rule stores.
