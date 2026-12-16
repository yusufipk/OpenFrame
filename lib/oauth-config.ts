export const isMockOAuthEnabled =
  process.env.NODE_ENV !== 'production' || process.env.CI === 'true';
