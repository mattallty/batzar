/**
 * How Better Auth's models map onto the tables of the account store
 * (`migrations/accounts/0002_owners.sql`): plural table names, snake_case columns, and the
 * words of the glossary (an Owner, a Workspace) in place of Better Auth's (a user, an
 * organization). Every field Better Auth writes must be listed here, or its column will not
 * exist; the tests exercise each model.
 */
export const ownerModel = {
  modelName: "owners",
  fields: {
    emailVerified: "email_verified",
    createdAt: "created_at",
    updatedAt: "updated_at",
  },
} as const;

export const sessionModel = {
  modelName: "owner_sessions",
  fields: {
    expiresAt: "expires_at",
    createdAt: "created_at",
    updatedAt: "updated_at",
    ipAddress: "ip_address",
    userAgent: "user_agent",
    userId: "owner_id",
  },
} as const;

/** The column the Workspace plugin adds to sessions. */
export const sessionWorkspaceFields = { activeOrganizationId: "active_workspace_id" } as const;

export const accountModel = {
  modelName: "owner_accounts",
  fields: {
    accountId: "account_id",
    providerId: "provider_id",
    userId: "owner_id",
    accessToken: "access_token",
    refreshToken: "refresh_token",
    idToken: "id_token",
    accessTokenExpiresAt: "access_token_expires_at",
    refreshTokenExpiresAt: "refresh_token_expires_at",
    createdAt: "created_at",
    updatedAt: "updated_at",
  },
} as const;

export const verificationModel = {
  modelName: "verifications",
  fields: {
    expiresAt: "expires_at",
    createdAt: "created_at",
    updatedAt: "updated_at",
  },
} as const;

export const passkeyModel = {
  modelName: "passkeys",
  fields: {
    publicKey: "public_key",
    userId: "owner_id",
    credentialID: "credential_id",
    deviceType: "device_type",
    backedUp: "backed_up",
    createdAt: "created_at",
  },
} as const;

export const workspaceModels = {
  organization: {
    modelName: "workspaces",
    fields: { createdAt: "created_at" },
  },
  member: {
    modelName: "workspace_members",
    fields: { organizationId: "workspace_id", userId: "owner_id", createdAt: "created_at" },
  },
  invitation: {
    modelName: "workspace_invitations",
    fields: {
      organizationId: "workspace_id",
      expiresAt: "expires_at",
      createdAt: "created_at",
      inviterId: "inviter_id",
    },
  },
} as const;
