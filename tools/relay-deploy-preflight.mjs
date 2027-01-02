/**
 * Classify persisted Relay queue records before a guarded backend restart.
 *
 * Relay persists local_batch and delivery/action evidence; execution is
 * derived by the status API and is not a field in queue.json. A claimed local
 * batch with no conversation/thread address or model report is still only
 * preloaded in Chrome and is safe to carry through a backend restart.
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
    job.status === 'claimed' &&
    !job.chat_url &&
    !job.result_chat_url &&
    !job.slack_thread_url &&
    !job.model_status;
  const localBatch = claimed.filter(job =>
    job.action !== 'close' && isPreloadedLocalBatch(job));
  const blocking = claimed.filter(job =>
    job.action !== 'close' && !isPreloadedLocalBatch(job));
  const legacyClose =
    queued.length - queuedWork.length +
    claimed.filter(job => job.action === 'close').length;

  return {queuedWork, localBatch, blocking, legacyClose};
}
