// Shared bound for child final reports (inline handoff results, collection, late delivery).
// The verdict usually closes a report, so an oversized one keeps its head and its tail.
export const FINAL_REPORT_LIMIT = 16000;
const TAIL_SHARE = 6000 / 16000;

export function truncateReport(text, limit = FINAL_REPORT_LIMIT) {
  if (text.length <= limit) return text;
  const tail = Math.floor(limit * TAIL_SHARE), head = limit - tail;
  return `${text.slice(0, head)}\n[harness: final report truncated at ${limit} of ${text.length} characters]\n${text.slice(text.length - tail)}`;
}
