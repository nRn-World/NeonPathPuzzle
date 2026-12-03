import { useEffect, useState } from "react";

/** Below this level (and unplugged) decorative effects run in their light mode. */
const LOW_BATTERY = 0.2;

/** The slice of the Battery Status API we use; it is not part of lib.dom. */
interface BatteryManagerLike extends EventTarget {
  level: number;
  charging: boolean;
}

type NavigatorWithBattery = Navigator & { getBattery?: () => Promise<BatteryManagerLike> };

/**
 * True on low, unplugged power. The Battery Status API is Chromium-only, so
 * every other browser simply gets false and keeps the full effects: this is
 * progressive enhancement, not a requirement.
 */
export function useBatterySaver(): boolean {
  const [saver, setSaver] = useState(false);

  useEffect(() => {
    const nav = typeof navigator === "undefined" ? null : (navigator as NavigatorWithBattery);
    if (typeof nav?.getBattery !== "function") return;

    let alive = true;
    let battery: BatteryManagerLike | null = null;
    const update = () => {
      if (alive) setSaver(battery !== null && battery.level <= LOW_BATTERY && !battery.charging);
    };

    nav.getBattery()
      .then(manager => {
        if (!alive) return;
        battery = manager;
        manager.addEventListener("levelchange", update);
        manager.addEventListener("chargingchange", update);
        update();
      })
      .catch(() => {
        // Permission or platform refused: keep the normal effects.
      });

    return () => {
      alive = false;
      if (battery) {
        battery.removeEventListener("levelchange", update);
        battery.removeEventListener("chargingchange", update);
      }
    };
  }, []);

  return saver;
}
