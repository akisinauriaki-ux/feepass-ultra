import { useEffect, useState } from "react";
import { formatCountdown } from "../lib/math";

interface LiveCountdownProps {
  targetUnixSec: number;
  className?: string;
  expiredLabel?: string;
}

/**
 * Isolates the 1-second countdown interval to a tiny leaf span ("Moving State Down")
 * so the surrounding dashboard tree never re-renders on every clock tick.
 */
export function LiveCountdown({
  targetUnixSec,
  className,
  expiredLabel,
}: LiveCountdownProps) {
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    setNowSec(Math.floor(Date.now() / 1000));
    const id = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [targetUnixSec]);

  const expired = targetUnixSec <= nowSec;
  return (
    <span className={className}>
      {expired && expiredLabel ? expiredLabel : formatCountdown(targetUnixSec, nowSec)}
    </span>
  );
}
