"use client";

import { createContext, useContext, type ReactNode } from "react";

export interface DashboardUser {
  id: string;
  email: string;
  name: string;
}

const DashboardUserContext = createContext<DashboardUser | null>(null);

export function DashboardUserProvider({
  initialUser,
  children,
}: {
  initialUser: DashboardUser | null;
  children: ReactNode;
}) {
  return (
    <DashboardUserContext.Provider value={initialUser}>
      {children}
    </DashboardUserContext.Provider>
  );
}

export function useDashboardUser(): DashboardUser | null {
  return useContext(DashboardUserContext);
}
