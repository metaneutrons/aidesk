"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
// The time zone in which the signed-in operator sees times (see the profile); none means the one of the device.
const Zone = createContext<string | null>(null);
const SetZone = createContext<((zone: string | null) => void) | null>(null);
export const useSetZone = () => useContext(SetZone);
export function TimeZone({ zone, children }: { zone: string | null; children: ReactNode }) {
  const [current, setCurrent] = useState(zone);
  useEffect(() => {
    setCurrent(zone);
  }, [zone]);
  return (
    <SetZone.Provider value={setCurrent}>
      <Zone.Provider value={current}>{children}</Zone.Provider>
    </SetZone.Provider>
  );
}
// The option that puts a date into that zone, to spread into the options of `Intl.DateTimeFormat`.
export function useZone(): { timeZone?: string } {
  const zone = useContext(Zone);
  return zone ? { timeZone: zone } : {};
}
