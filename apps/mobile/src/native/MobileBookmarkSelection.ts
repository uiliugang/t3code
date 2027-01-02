import { createContext } from "react";
export const MobileBookmarkSelection = createContext<((text: string) => void) | null>(null);
