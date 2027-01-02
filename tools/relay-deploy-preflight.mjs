/**
 * Classify Relay queue records before a guarded backend restart.
 *
 * A claimed foreground job may be inside a live browser action and blocks
 * deployment. A claimed local_batch record is safe only when it is durably
 * preloaded, not started and has no delivered chat/thread identity. The
 * Chrome local queue and the server-side queue backup preserve that work.
 */
export function inspectRelayDeployQueue(state) {
  if (!state || !Array.isArray(state.jobs)) {
    throw new Error('Invalid existing queue schema');
  }

  const queued = state.jobs.filter(job => job.status === 'queued');
  const claimed = state.jobs.filter(job => job.status === 'claimed');
  const queuedWork = queued.filter(job => job.action !== 'close');
  const isPreloadedLocalBatch = job =>
    job.local_batch === true &&
    job.execution === 'not_started' &&
    !job.chat_id &&
    !job.slack_thread_url;
  const localBatch = claimed.filter(job =>
    job.action !== 'close' && isPreloadedLocalBatch(job));
  const blocking = claimed.filter(job =>
    job.action !== 'close' && !isPreloadedLocalBatch(job));
  const legacyClose =
    queued.length - queuedWork.length +
    claimed.filter(job => job.action === 'close').length;

  return {queuedWork, localBatch, blocking, legacyClose};
}
