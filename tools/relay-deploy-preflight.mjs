/**
 * Classify persisted Relay queue records before a guarded backend restart.
 *
 * Relay persists local_batch plus delivery/action evidence; execution is
 * derived by the status API and is not a field in queue.json. Explicitly
 * empty action history is safe; a future persistent-goal preload is also
 * safe when its goal identity/schedule and no-delivery fields are present.
 * Legacy or action-bearing claims remain blocking.
 */
export function inspectRelayDeployQueue(state) {
  if (!state || !Array.isArray(state.jobs)) {
    throw new Error('Invalid existing queue schema');
  }

  const queued = state.jobs.filter(job => job.status === 'queued');
  const claimed = state.jobs.filter(job => job.status === 'claimed');
  const queuedWork = queued.filter(job => job.action !== 'close');
  const isFutureGoalPreload = job =>
    job.action === 'start' &&
    typeof job.goal_id === 'string' && job.goal_id.length > 0 &&
    typeof job.goal_lane_id === 'string' && job.goal_lane_id.length > 0 &&
    typeof job.scheduled_at === 'string' &&
    Number.isFinite(Date.parse(job.scheduled_at)) &&
    Date.parse(job.scheduled_at) > Date.now();
  const isPreloadedLocalBatch = job => {
    const noActionHistory =
      (Array.isArray(job.model_action_events) && job.model_action_events.length === 0) ||
      (!Object.hasOwn(job, 'model_action_events') && isFutureGoalPreload(job));
    return job.local_batch === true &&
      job.status === 'claimed' &&
      !job.chat_url &&
      !job.result_chat_url &&
      !job.slack_thread_url &&
      !job.model_status &&
      noActionHistory;
  };
  const localBatch = claimed.filter(job =>
    job.action !== 'close' && isPreloadedLocalBatch(job));
  const blocking = claimed.filter(job =>
    job.action !== 'close' && !isPreloadedLocalBatch(job));
  const legacyClose =
    queued.length - queuedWork.length +
    claimed.filter(job => job.action === 'close').length;

  return {queuedWork, localBatch, blocking, legacyClose};
}
