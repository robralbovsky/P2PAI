"use client";
// Shared between the live status bar (model badges) and the API snippet: clicking a badge puts that
// model into the snippet.
import { createContext, useContext, useState, type ReactNode } from "react";

export const DEFAULT_MODEL = "llama3.2:3b";

const Ctx = createContext<{ model: string; setModel: (m: string) => void }>({ model: DEFAULT_MODEL, setModel: () => {} });

export function ModelProvider({ children }: { children: ReactNode }) {
  const [model, setModel] = useState(DEFAULT_MODEL);
  return <Ctx.Provider value={{ model, setModel }}>{children}</Ctx.Provider>;
}

export const useModel = () => useContext(Ctx);
