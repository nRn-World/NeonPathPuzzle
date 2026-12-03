import { useEffect, useState } from "react";

const isVisible = () => typeof document === "undefined" || !document.hidden;

/**
 * True while the tab is in the foreground. Decorative canvases use it to park
 * their animation loops in a hidden tab instead of burning frames offscreen.
 */
export function usePageVisibility(): boolean {
  const [visible, setVisible] = useState(isVisible);

  useEffect(() => {
    // The tab can hide between the first render and this effect.
    const onChange = () => setVisible(!document.hidden);
    onChange();
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  return visible;
}
