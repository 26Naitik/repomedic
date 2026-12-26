import { useEffect, useState } from "react";
import { getLatestRateLimit, isRateLimitBlocked, subscribeRateLimit } from "../services/githubApi";

/**
 * Subscribe to live GitHub rate-limit updates and automatically schedule a re-render
 * when a known `resetAtMs` expiry timestamp is reached.
 */
export function useRateLimitStatus(overrideQuota = null) {
  const [liveRateLimit, setLiveRateLimit] = useState(() => getLatestRateLimit());
  const [resetTick, setResetTick] = useState(0);

  useEffect(() => subscribeRateLimit(setLiveRateLimit), []);

  const rateLimit = overrideQuota || liveRateLimit;
  const resetAtMs =
    rateLimit &&
    rateLimit.remaining === 0 &&
    typeof rateLimit.resetAtMs === "number" &&
    Number.isFinite(rateLimit.resetAtMs)
      ? rateLimit.resetAtMs
      : null;

  useEffect(() => {
    if (resetAtMs === null) return undefined;
    const remainingMs = resetAtMs - Date.now();
    if (remainingMs <= 0) return undefined;

    const timerId = setTimeout(() => {
      setResetTick((prev) => prev + 1);
    }, Math.min(remainingMs, 0x7fffffff));

    return () => clearTimeout(timerId);
  }, [resetAtMs, resetTick]);

  return {
    rateLimit,
    isRateLimitedNow: isRateLimitBlocked(rateLimit),
  };
}
