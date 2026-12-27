// Makes two demo runs comparable. It hides only what changes by itself between runs:
// binlog file names, positions, transaction ids, times, durations, temp paths and ports.
// Values, table names and counts are never touched.
const TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z`;

export function normalizeDemoOutput(text: string): string {
  return text
    .replace(/binlog\.\d{6}:\d+-\d+/g, '<TXID>') // transaction id: file:start-end
    .replace(/binlog\.\d{6}:\d+/g, '<POS>') // a single position
    .replace(/binlog\.\d{6}/g, '<BINLOG>')
    .replace(new RegExp(TIME, 'g'), '<TIME>')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, '<TIME>')
    .replace(/\(\d+ms\)/g, '(<MS>)')
    .replace(/(?:\/[\w.-]+)*\/undo-demo-[A-Za-z0-9]+/g, '<TMP>')
    .replace(/(\b(?:mysql-undo-\d+(?:-full)?|127\.0\.0\.1)):\d{2,5}\b/g, '$1:<PORT>');
}
