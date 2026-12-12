import { createContext, useContext } from "react";

export const IxConnectionSlot = createContext<
  ((node: HTMLDivElement | null) => void) | null
>(null);

export function IxCardSlot() {
  const ref = useContext(IxConnectionSlot);
  return ref ? <div ref={ref} className="mx-4 empty:hidden" /> : null;
}
