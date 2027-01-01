export function scopeSearchQuery(value: unknown): string {
  const query = typeof value === 'string' ? value.trim() : '';
  if (!query || query.length > 100) throw new Error('INVALID_SCOPE_INPUT');
  return query;
}

export function scopeSearchTitle(title: unknown): string {
  // Replace control characters before emitting plain-text labels.
  return typeof title === 'string'
    ? title
        .replace(/\p{Cc}/gu, ' ')
        .trim()
        .slice(0, 200)
    : '';
}
