import type { ReactNode } from "react";
import { createClient } from "@/lib/supabase/server";
import type { DashboardUser } from "@/components/dashboard/user-context";
import { DashboardLayoutClient } from "./layout-client";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  let initialUser: DashboardUser | null = null;
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (user) {
      initialUser = {
        id: user.id,
        email: user.email ?? "",
        name: user.user_metadata?.full_name ?? user.email?.split("@")[0] ?? "User",
      };
    }
  } catch {
    initialUser = null;
  }

  return <DashboardLayoutClient initialUser={initialUser}>{children}</DashboardLayoutClient>;
}
