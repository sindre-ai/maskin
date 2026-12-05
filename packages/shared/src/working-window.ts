/**
 * How recently an agent must have logged a step (a tool call, a message or a file) to count as
 * working. One rule for the chat list row line, the Working filter and the "agents working" count
 * in the footer, on web and iPhone, so the three never disagree. Nothing logged in this window, or
 * nothing known, means nothing is shown.
 */
export const WORKING_STEP_WINDOW_MS = 60 * 1000
