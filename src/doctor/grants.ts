/** An account name, split from CURRENT_USER(). A user name may hold `@`, a host may not. */
export function splitAccount(account: string): { user: string; host: string } {
  const i = account.lastIndexOf('@');
  return i < 0 ? { user: account, host: '%' } : { user: account.slice(0, i), host: account.slice(i + 1) };
}

/** Control characters, NUL and backslash: how they are read depends on the administrator's sql_mode, so they are never quoted. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\\\u2028\u2029]/;

const lit = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const ident = (s: string): string => `\`${s.replaceAll('`', '``')}\``;
/** `_` and `%` in a schema name of a GRANT are wildcards. Escaped, the grant covers this schema only. */
const schemaPattern = (s: string): string => ident(s.replaceAll('_', '\\_').replaceAll('%', '\\%'));

/** `'user'@'host'`, or null when the name cannot be quoted safely. */
export function grantee(account: string): string | null {
  const { user, host } = splitAccount(account);
  if (UNSAFE.test(user) || UNSAFE.test(host)) return null;
  return `${lit(user)}@${lit(host)}`;
}

export const UNQUOTABLE_NOTE = 'The account or schema name has characters that cannot be quoted safely; write the GRANT by hand.';

/** `GRANT <privileges> ON <scope> TO 'user'@'host';`. Null when a name cannot be quoted safely. Never a password, never WITH GRANT OPTION. */
export function grantStatement(privileges: string[], scope: { schema: string } | 'global', account: string): string | null {
  const to = grantee(account);
  if (!to) return null;
  if (scope === 'global') return `GRANT ${privileges.join(', ')} ON *.* TO ${to};`;
  if (UNSAFE.test(scope.schema)) return null;
  return `GRANT ${privileges.join(', ')} ON ${schemaPattern(scope.schema)}.* TO ${to};`;
}
