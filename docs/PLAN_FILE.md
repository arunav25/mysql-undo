# Plan file

`serializePlan(plan)` gives the text of `undo.plan.json`. `writePlanFile(path, plan)` writes it. `parsePlan(text)` reads it back.

- **The file holds row data** (before and after images). Treat it like the table. `writePlanFile` creates it with mode 0600 and refuses to overwrite a file or follow a symlink. Tell the user this when you write it.
- **Format version.** `formatVersion` is `3` (version 3 changed ENUM, SET, YEAR, text and JSON cells, see Values; version 2 added `source.serverUuid`; an older file is refused: run `plan` again). `parsePlan` rejects any other version with `PlanFileError` (`kind: 'version'`). The field names may still change until the owner approves `apply`. Every change bumps the version.
- **Checksum.** `checksum` is the SHA-256 of the `plan` object as written. It finds accidental edits and damage. It is not authentication: whoever can edit the file can write a new checksum. `apply` does not trust the file more than the database: it re-checks the server identity, the schema and every row under locks, and re-derives the key, the column set and every value from the live table.
- **Shape.** `parsePlan` checks every field and throws `PlanFileError` (`kind: 'malformed'`, `'checksum'`, `'too-large'`) before it returns anything. The default size limit is 64 MiB. It does not stream.
- **Values.** `null`, strings and numbers are plain JSON. BIGINT and DECIMAL are strings. A Buffer is `["b", "<hex>"]` and `-0` is `["z"]`. No cell is ever an array otherwise. ENUM is the stored index (a number, 1 or more), SET the stored bit mask (a string of digits), YEAR a number (0 for 0000). Text is a string when the column is utf8mb4, utf8mb3 or ascii and the bytes are valid UTF-8, otherwise a Buffer of the stored bytes; the charset is never in the file, `apply` takes it from the live column. JSON is a string in the exact form MySQL prints; `apply` refuses any other form. No cell can carry a charset name, a label or SQL.
- `sql` is kept to read. `apply` builds its statements from `operations` and must not run `sql`.
- No credential, host or URI is ever written.

```json
{ "formatVersion": 3, "checksum": "sha256:...", "plan": { "sql": "...", "applicable": true, "operations": [], "conflicts": [], "refusals": [], "warnings": [], "stats": {}, "source": {} } }
```
