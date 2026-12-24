/**
 * The two lines that tell an agent to keep its progress note up to date (report_work). Added to the
 * start prompt only for a run that carries a work item while the workspace's work judge is on, so
 * every other run keeps today's prompt size.
 */
export const REPORT_WORK_BLOCK = `## Report your progress
As you work, call report_work with what is done and what is left (and your branch and files), and call it once more at the end with self_report set to done, continue or blocked. A run that is cut off keeps the note; the final message is lost.

`
