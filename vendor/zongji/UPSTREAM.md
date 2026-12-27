# Vendored zongji

This directory holds `@vlasky/zongji` 0.9.0 with one small patch (`zongji.patch`). It is MIT licensed (`LICENSE`, copyright the upstream authors). Do not edit these files without regenerating the patch (see "How to change this directory").

## Upstream check (2026-12-27)

- Latest release: 0.9.0 (`npm view @vlasky/zongji`: `latest = 0.9.0`, modified 2026-07-06). The 0.10.0 on `master` is not released, so it is not used.
- Tarball integrity: `sha512-MF3HiPZLolUdU/jIcRw2qgwYvFQB14xNPCyU/cPMAvVyo4ogxqwpOmdIwdOw8YM0deC6DT/hAKcTlXQs5+sHvQ==` (same as `package-lock.json`; `scripts/vendor-verify.mjs` reads it from there)
- CHANGELOG 0.9.0 and 0.8.0: No entry fixes any gap below.

Gap, upstream code (`lib/common.js` of 0.9.0, function `readMysqlValue`), and whether it is fixed upstream:

- SET labels (comma, quote, non-ASCII; bits above 31 use a 32-bit JS integer). Upstream code: `case MysqlTypes.SET`, line 653. Not fixed in 0.9.0.
- ENUM label; index 0 and the empty label both read as empty. Upstream code: `case MysqlTypes.ENUM`, line 677. Not fixed in 0.9.0.
- CHAR/VARCHAR decoded by iconv, lossy (sjis 0x5C, invalid sequences, latin1 -> cp1252). Upstream code: `MysqlTypes.VARCHAR` / `STRING`, lines 698-735; `decodeTextColumn`, line 464. Not fixed in 0.9.0.
- TEXT decoded by iconv. Upstream code: `MysqlTypes.BLOB` family, lines 736-755. Not fixed in 0.9.0.
- JSON rebuilt as a JS value or re-printed (doubles, decimals, key order, opaque values). Upstream code: `MysqlTypes.JSON`, lines 756-775; `lib/json_decode.js`. Not fixed in 0.9.0.
- YEAR 0000 reads as 1900. Upstream code: `MysqlTypes.YEAR`, line 969 (`raw + 1900`). Not fixed in 0.9.0.

## Changes (see `zongji.patch`)

All changes are behind one new constructor argument, `new ZongJi(dsn, { rawValues: { enumSet, year, text, json } })`. With every option off (the default) the code returns what 0.9.0 returns. A test (`test/reader/vendored-equals-stock.test.ts`) reads a real binlog with both and compares.

- `enumSet` returns ENUM: the stored index as a number. SET: the stored bit mask as a decimal string (exact to 64 members). Labels are not needed to restore a row, and labels with a comma, quote or 4-byte character cannot be mapped exactly. The caller writes the index or mask.
- `year` returns YEAR 0000 as `0`. Upstream adds 1900 to every value, so 0000 and 1900 were the same.
- `text` returns CHAR, VARCHAR and TEXT as a `Buffer` of the stored bytes (when the column has a charset). No iconv decode, so no loss. The caller writes the bytes with the column's own charset introducer.
- `json` returns JSON as a `Buffer` of the binary document. `src/json/jsonb.ts` renders it as MySQL prints it, without a JS number or object.

`index.d.ts` is the upstream file plus the `RawValueOptions` type and the second constructor argument.

## How to change this directory

1. Edit the files here.
2. `node scripts/vendor-verify.mjs --update` writes `zongji.patch` (a diff against the pinned release from the registry, checked against the integrity in `package-lock.json`).
3. `npm run vendor:verify` must pass. CI runs it.

