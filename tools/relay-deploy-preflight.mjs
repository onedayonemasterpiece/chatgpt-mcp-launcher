/**
 * Classify persisted Relay queue records before a guarded backend restart.
 *
 * Relay persists local_batch plus delivery/action evidence; execution is
 * derived by the status API and is not a field in queue.json. Only an
 * explicitly local batch with no delivered chat/thread URL and an empty
 * model-action event list is safe to carry through a backend restart.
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
    !job.chat_url &&
    !job.slack_thread_url &&
    Array.isArray(job.model_action_events) &&
    job.model_action_events.length === 0;
  const localBatch = claimed.filter(job =>
    job.action !== 'close' && isPreloadedLocalBatch(job));
  const blocking = claimed.filter(job =>
    job.action !== 'close' && !isPreloadedLocalBatch(job));
  const legacyClose =
    queued.length - queuedWork.length +
    claimed.filter(job => job.action === 'close').length;

  return {queuedWork, localBatch, blocking, legacyClose};
}
